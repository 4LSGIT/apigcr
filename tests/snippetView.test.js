// tests/snippetView.test.js
//
// Snippet box S2b in the shell (ref/MCP_OAUTH_DESIGN.md §13.3): the REAL
// public/js/ycSnippetView.js (and the real public/js/ycCodeBox.js beside it,
// whose formatting it borrows) evaluated in a JSDOM page whose address carries
// ?snippet=…, with window.apiSend answering from a table, window.ycSealedBox a
// recording stand-in (JSDOM loads no frame and has no worker — the real box in
// a real browser is tests/codeBoxSealed.browser.test.js) and a stand-in Swal.
// Every control is driven the way a person drives it: a click or a key
// dispatched on the rendered element, never a call of a function.
//
//   - the one way in: the id is read from the page's own address once, opened
//     by openPending() with no arguments, used up, taken out of the bar, kept
//     in no storage; nothing else names a snippet (the shell's call sites and
//     the absence of any other are pinned on source);
//   - nothing runs on open; Run is never focused by the page; Enter / Space run only ON the focused Run button, once, never on repeat;
//   - everything from the snippet is text, hidden characters made visible;
//   - Run posts the id and never the code, runs what the SERVER answered, and
//     only when that is the text on screen;
//   - who is shown Run (the server's may_run, never a role this page knows); Discard; the newer version; Close; the one 404 line;
//   - another person's snippet, for someone that person named (S4, §13.6):
//     whose it is, as text; no Discard; Casey's read, the tick-box and
//     review_ack exactly as for the owner;
//   - Casey's read (S3, §13.5): the panel's exact words for each state, that
//     every reviewer string is text with hidden characters marked, the
//     tick-box that gates Run, the bounded wait (on a clock the test drives:
//     no wall-clock wait), and that with review_enabled absent — every test
//     above the last describe — the view is what it was before S3.

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VIEW_SRC = read('public/js/ycSnippetView.js');
const HIDDEN_SRC = read('public/js/ycHiddenText.js');   // the one definition of what is shown as ⟨U+XXXX⟩ (shared with the sealed box)
const BOX_SRC = read('public/js/ycCodeBox.js');
const INDEX = read('public/index.html');

const CODE = 'const c = await apiSend("/api/cases/5");\nreturn c.status;';
const SNIP = (over = {}) => ({ id: 5, title: 'Close the Smith file', purpose: 'Sets the case status to Closed.\nNothing else.', client_name: 'Example AI',
  created_at: '2026-12-26T15:04:05.000Z', version: 2, bytes: 57, sha256: 'a'.repeat(64), code: CODE, runnable: true, reason: null, withdrawn: false, newer_id: null, mine: true, may_run: true, ...over });
const apiError = (status, body) => Object.assign(new Error('HTTP ' + status), { name: 'ApiError', status, body, url: '/x', method: 'GET' });

/** A clock the test drives, in place of the page's setTimeout: advance(ms) runs what falls due, in order. */
function fakeClock(w, flush) {
  let now = 0; let seq = 0; const q = [];
  w.setTimeout = (fn, ms) => { const id = ++seq; q.push({ id, at: now + (Number(ms) || 0), fn }); return id; };
  w.clearTimeout = (id) => { const i = q.findIndex((x) => x.id === id); if (i >= 0) q.splice(i, 1); };
  return {
    waiting: () => q.length,
    async advance(ms) {
      const end = now + ms;
      for (let guard = 0; guard < 1000; guard++) {
        q.sort((a, b) => a.at - b.at || a.id - b.id);
        if (!q.length || q[0].at > end) break;
        const x = q.shift(); now = x.at; x.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

// `rv` (Casey's read): absent = the server says nothing of it (off). Else { get: review | () => review, post: () => Promise } —
// what GET answers as `review` beside review_enabled: true, and what POST …/review answers.
function boot({ url = 'https://app.example.test/?snippet=5', roles = 'staff,su', viewAs = false, box = true, snippets = { 5: SNIP() }, open: openRun, finish, swal = { isConfirmed: true }, withdrawAnswer, rv, clock = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body' + (viewAs ? ' class="view-as-active"' : '') + '><button id="behind">behind</button></body></html>',
    { runScripts: 'dangerously', pretendToBeVisual: true, url });
  const w = dom.window;
  const log = [];
  if (roles !== null) w.firmData = { currentUser: { user: 6, roles } };
  w.apiSend = (u, method, payload) => {
    log.push(payload === undefined ? ['apiSend', u, method] : ['apiSend', u, method, payload]);
    let m;
    if ((m = /^\/api\/code-box\/snippets\/(\d+)$/.exec(u)) && method === 'GET') {
      const s = snippets[m[1]];
      if (s instanceof Error) return Promise.reject(s);
      if (!s) return Promise.reject(apiError(404, { status: 'error', message: 'Snippet not found' }));
      if (!rv) return Promise.resolve({ status: 'success', snippet: s });
      const got = typeof rv.get === 'function' ? rv.get(Number(m[1])) : rv.get;
      if (got instanceof Error) return Promise.reject(got);
      return Promise.resolve({ status: 'success', review_enabled: true, review: got === undefined ? null : got, snippet: s });
    }
    if (/^\/api\/code-box\/snippets\/\d+\/review$/.test(u) && method === 'POST') return rv && rv.post ? rv.post() : Promise.reject(new Error('unexpected review request'));
    if (/^\/api\/code-box\/snippets\/\d+\/withdraw$/.test(u)) return withdrawAnswer ? withdrawAnswer() : Promise.resolve({ status: 'success', id: 5, withdrawn_at: '2026-12-27T10:00:00.000Z' });
    if (u === '/api/code-box/runs') return openRun ? openRun(payload) : Promise.resolve({ status: 'success', run_id: 9, mode: 'sealed', lifetime_s: 1800, snippet_id: payload.snippet_id, sha256: 'a'.repeat(64), code: (snippets[payload.snippet_id] || {}).code });
    if (/^\/api\/code-box\/runs\/\d+\/finish$/.test(u)) return finish ? finish(payload) : Promise.resolve({ status: 'success' });
    return Promise.reject(new Error('unexpected call ' + u));
  };
  const runs = [];
  if (box) {
    w.ycSealedBox = { run(code, opts) {
      let settle;
      const rec = { code, opts, stopped: null, finish: (o) => settle(Object.assign({ ok: true, value: undefined, error: null, killed: null, line: null, calls: 0, asks: 0 }, o)) };
      rec.done = new Promise((r) => { settle = r; });
      runs.push(rec);
      log.push(['box.run', code, opts.runId]);
      return { done: rec.done, stop: (why) => { rec.stopped = why; rec.finish({ ok: false, killed: why || 'stopped' }); } };
    } };
  }
  const swalCalls = [];
  w.Swal = { fire(o) { swalCalls.push(o); return Promise.resolve(typeof swal === 'function' ? swal(o) : swal); } };
  const d = w.document;
  d.getElementById('behind').focus();
  const q = (s) => d.querySelector('#ycSnippetView ' + s);
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
  const time = clock ? fakeClock(w, flush) : null;   // installed before the view is evaluated
  w.eval(HIDDEN_SRC);
  w.eval(BOX_SRC);
  w.eval(VIEW_SRC);
  const key = (el, k, init = {}, type = 'keydown') => { const e = new w.KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...init }); el.dispatchEvent(e); return e; };
  const shown = (s) => { const n = q(s); if (!n) return false; for (let x = n; x && x.id !== 'ycSnippetView'; x = x.parentElement) if (x.hidden) return false; return !d.getElementById('ycSnippetView').hidden; };
  return { w, d, q, log, runs, swalCalls, flush, key, shown, time, root: () => d.getElementById('ycSnippetView'), close: () => w.close() };
}

let t;
afterEach(() => { if (t) t.close(); t = null; });
const opened = async (opts) => { t = boot(opts); t.w.ycSnippetView.openPending(); await t.flush(); return t; };

describe('the one way in: ?snippet=<digits> in the page\'s own address', () => {
  test('loading the module does nothing visible: no request, no view, the address as it was, nothing stored', () => {
    t = boot({ url: 'https://app.example.test/?open=tabHome&snippet=5#here' });
    expect(t.log).toEqual([]);
    expect(t.root()).toBeNull();
    expect(t.w.location.href).toBe('https://app.example.test/?open=tabHome&snippet=5#here');
    expect([t.w.localStorage.length, t.w.sessionStorage.length]).toEqual([0, 0]);
  });

  test('openPending() after sign-in: takes the parameter out of the bar (the rest kept), fetches that snippet once, and the id is used up', async () => {
    t = boot({ url: 'https://app.example.test/?open=tabHome&snippet=5#here' });
    expect(t.w.ycSnippetView.openPending()).toBe(true);
    expect(t.w.location.href).toBe('https://app.example.test/?open=tabHome#here');
    await t.flush();
    expect(t.log).toEqual([['apiSend', '/api/code-box/snippets/5', 'GET']]);
    expect(t.w.ycSnippetView.isOpen()).toBe(true);
    // a second call opens nothing: there is no id left, whatever is passed
    t.d.querySelector('#ycSnippetView .ysv-close').click();
    expect(t.w.ycSnippetView.openPending()).toBe(false);
    expect(t.w.ycSnippetView.openPending(5)).toBe(false);
    expect(t.w.ycSnippetView.openPending({ id: 5 }, 5, '5')).toBe(false);
    await t.flush();
    expect(t.log).toHaveLength(1);
    expect(t.w.ycSnippetView.isOpen()).toBe(false);
    expect([t.w.localStorage.length, t.w.sessionStorage.length]).toEqual([0, 0]);
    expect(t.w.document.cookie).toBe('');
  });

  test.each([
    ['letters', '?snippet=abc'], ['digits then letters', '?snippet=5x'], ['a sign', '?snippet=-5'], ['a plus', '?snippet=%2B5'], ['zero', '?snippet=0'],
    ['a leading zero', '?snippet=05'], ['a fraction', '?snippet=5.5'], ['an exponent', '?snippet=1e3'], ['hex', '?snippet=0x5'], ['empty', '?snippet='],
    ['a space', '?snippet=%205'], ['seventeen digits', '?snippet=12345678901234567'], ['given twice', '?snippet=5&snippet=6'], ['given twice, the same', '?snippet=5&snippet=5'],
    ['an array spelling', '?snippet[]=5'], ['another name', '?snippets=5'], ['in the hash only', '#snippet=5'], ['no parameter', ''],
  ])('ignored silently: %s', async (_n, tail) => {
    t = boot({ url: 'https://app.example.test/' + tail });
    expect(t.w.ycSnippetView.openPending()).toBe(false);
    await t.flush();
    expect(t.log).toEqual([]);
    expect(t.root()).toBeNull();
    expect(new t.w.URL(t.w.location.href).searchParams.has('snippet')).toBe(false);   // taken out of the bar all the same
  });

  test('forget() (the shell\'s logout) drops an id nobody opened yet, and closes a view that is open', async () => {
    t = boot();
    t.w.ycSnippetView.forget();
    expect(t.w.location.search).toBe('');
    expect(t.w.ycSnippetView.openPending()).toBe(false);
    await t.flush();
    expect(t.log).toEqual([]);
    t.close();
    await opened();
    expect(t.shown('.ysv-code')).toBe(true);
    t.w.ycSnippetView.forget();
    expect(t.w.ycSnippetView.isOpen()).toBe(false);
    expect(t.root().hidden).toBe(true);
    expect(t.q('.ysv-code').textContent).toBe('');           // the last person's code is not left in the page
    expect(t.q('.ysv-title').textContent).toBe('');
  });

  test('the module offers no way to name a snippet: four functions and three text helpers, none taking an id', () => {
    t = boot();
    const api = t.w.ycSnippetView;
    expect(Object.keys(api).sort()).toEqual(['_lineCount', '_scan', '_visible', 'close', 'forget', 'isOpen', 'openPending']);
    expect(Object.isFrozen(api)).toBe(true);
    expect([api.openPending.length, api.forget.length, api.close.length, api.isOpen.length]).toEqual([0, 0, 0, 0]);
    // no message listener, no storage, no hash route, and the only id read is this page's own address
    expect(VIEW_SRC).not.toMatch(/addEventListener\(\s*['"](message|hashchange|storage|popstate)['"]/);
    expect(VIEW_SRC).not.toMatch(/localStorage|sessionStorage|document\.cookie|postMessage|BroadcastChannel|innerHTML|insertAdjacentHTML|document\.write/);
    expect(VIEW_SRC.match(/\bopen\(([^)]*)\)/g).filter((x) => !/^open\(\)$/.test(x)).sort()).toEqual(['open(id)', 'open(id)', 'open(s.newer_id)']);
  });
});

describe('the shell (public/index.html): where the view is loaded, opened and forgotten', () => {
  test('the script is loaded once, after the sealed box', () => {
    expect(INDEX.split('<script src="/js/ycSnippetView.js"></script>')).toHaveLength(2);
    expect(INDEX.indexOf('<script src="/js/ycSealedBox.js"></script>')).toBeLessThan(INDEX.indexOf('<script src="/js/ycSnippetView.js"></script>'));
  });
  test('opened only from loadUserContext (signed in, the workspace restored), with no argument', () => {
    const at = INDEX.indexOf('window.ycSnippetView.openPending()');
    expect(at).toBeGreaterThan(-1);
    expect(INDEX.split('ycSnippetView.openPending();').length).toBe(2);     // ONE call in the whole shell
    expect(INDEX.split('ycSnippetView.forget();').length).toBe(4);          // logout; a sign-in as someone else (and its fail-closed catch)
    expect(INDEX).not.toMatch(/ycSnippetView\.(open|show|load|run)\(/);
    const fn = INDEX.slice(INDEX.indexOf('async function loadUserContext()'), INDEX.indexOf('initAuth();', INDEX.indexOf('async function loadUserContext()')));
    expect(fn).toContain('try { if (window.ycSnippetView) window.ycSnippetView.openPending(); }');
    expect(fn.indexOf('enableWorkspaceUrlSync();')).toBeLessThan(fn.indexOf('window.ycSnippetView.openPending()'));
  });
  test('logout forgets it: the next sign-in on this page never sees the last person\'s snippet', () => {
    const fn = INDEX.slice(INDEX.indexOf('    function logout() {'), INDEX.indexOf('loginBlocking();', INDEX.indexOf('    function logout() {')));
    expect(fn).toContain('if (window.ycSnippetView) window.ycSnippetView.forget();');
  });
  test('a sign-in as someone else closes a view that is open (the session ran out, another person typed their name); the same person keeps it; a link nobody opened is left for whoever signs in', () => {
    const login = INDEX.slice(INDEX.indexOf('async function login(username, password) {'), INDEX.indexOf('// ── Sending while the firm is closed'));
    const a = login.indexOf('// A filed snippet on screen belongs to whoever opened it'), b = login.indexOf('// The page has a holder (PAGE_HOLDER): only that person carries on');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(login.indexOf('AUTH_STATE.jwt = data.token;')).toBeGreaterThan(b);      // decided BEFORE the old token is replaced
    const block = new Function('window', 'AUTH_STATE', 'getJwtPayload', 'data', login.slice(a, b));
    const outcome = ({ open, was, now, decode }) => {
      let forgot = 0;
      const w = { ycSnippetView: { isOpen: () => open, forget: () => { forgot++; } } };
      block(w, { jwt: 'old' }, decode || ((tok) => (tok === 'old' ? was : now)), { token: 'new' });
      return forgot;
    };
    expect(outcome({ open: true, was: { sub: 6 }, now: { sub: 6 } })).toBe(0);
    expect(outcome({ open: true, was: { sub: 6 }, now: { sub: '6' } })).toBe(0);
    expect(outcome({ open: true, was: { sub: 6 }, now: { sub: 7 } })).toBe(1);
    expect(outcome({ open: true, was: null, now: { sub: 6 } })).toBe(1);
    expect(outcome({ open: true, was: { sub: 6 }, now: null })).toBe(1);
    expect(outcome({ open: true, was: { sub: 6, view_as: true }, now: { sub: 6 } })).toBe(1);
    expect(outcome({ open: true, decode: () => { throw new Error('bad token'); } })).toBe(1);
    expect(outcome({ open: false, was: { sub: 6 }, now: { sub: 7 } })).toBe(0);      // the pending link survives the first sign-in, whoever's stale token was there
    block({}, { jwt: 'old' }, () => null, { token: 'new' });                            // the module not loaded: nothing thrown
  });
  test('signing in happens on this page, without a navigation: the login is a dialog that posts /login and stores only the token', () => {
    // Neither navigates itself. Each leaves the page in ONE place, through ycLeaveHeldPage(), and only where the page
    // already has a holder: a sign-in as someone else, and "Not <name>? Sign out". That keeps ?snippet= and ?draft=
    // (tests/reloginLock.test.js).
    const NAV = /location\.(assign|replace|reload|href)|history\./;
    const login = INDEX.slice(INDEX.indexOf('async function login(username, password) {'), INDEX.indexOf('// ── Sending while the firm is closed'));
    expect(login).toContain('await fetch("/login", {');
    expect(login).not.toMatch(NAV);
    const la = login.indexOf('      if (PAGE_HOLDER) {'), lb = login.indexOf("      // Cache username for next login's prefill");
    expect(la).toBeGreaterThan(-1);
    expect(lb).toBeGreaterThan(la);
    expect(login.match(/ycLeaveHeldPage\(\)/g).length).toBe(1);
    expect(login.slice(la, lb)).toContain('ycLeaveHeldPage();');
    const blocking = INDEX.slice(INDEX.indexOf('async function loginBlocking() {'), INDEX.indexOf('async function login(username, password) {'));
    expect(blocking).toContain('await Swal.fire({');
    expect(blocking).not.toMatch(NAV);
    const ba = blocking.indexOf('  if (locked && result && result.dismiss === Swal.DismissReason.cancel) {');
    expect(ba).toBeGreaterThan(-1);
    expect(blocking.match(/ycLeaveHeldPage\(\)/g).length).toBe(1);
    expect(blocking.slice(ba)).toContain('ycLeaveHeldPage();');
  });
  test('nothing else in public/ can open it: no launcher item, no pane, no other script names the module', () => {
    const hits = [];
    const walk = (dir) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) { if (!/^(assets|vendor|webfonts|fonts|img|images)$/.test(f.name)) walk(p); continue; }
        if (!/\.(html|js)$/.test(f.name)) continue;
        const n = fs.readFileSync(p, 'utf8').split('ycSnippetView').length - 1;
        if (n) hits.push(path.relative(path.join(ROOT, 'public'), p));
      }
    };
    walk(path.join(ROOT, 'public'));
    expect(hits.sort()).toEqual(['index.html', 'js/ycCodeBox.js', 'js/ycDraftView.js', 'js/ycSnippetView.js']);
    // the message draft's view (public/js/ycDraftView.js) only ASKS whether this one is open, so that the two are never open together
    const DRAFT_SRC = read('public/js/ycDraftView.js').split('\n').filter((l) => !/^\s*(\/\*|\*|\/\/)/.test(l)).join('\n');
    expect(DRAFT_SRC.match(/ycSnippetView[.\w]*(\([^)]*\))?/g)).toEqual(['ycSnippetView', 'ycSnippetView.isOpen', 'ycSnippetView.isOpen()']);
    // the Code window names it in its header comment only
    expect(BOX_SRC.split('\n').filter((l) => l.includes('ycSnippetView')).every((l) => /^\s*\*|\/\/ these two: public\/js\/ycSnippetView\.js/.test(l))).toBe(true);
    expect(BOX_SRC).not.toMatch(/window\.ycSnippetView|ycSnippetView\.(?!js\b)/);
    expect(BOX_SRC.slice(0, BOX_SRC.indexOf("(function () {"))).toContain('public/js/ycSnippetView.js');
    expect(read('public/js/featureRegistry.js')).not.toMatch(/snippet/i);
  });
  test('the Code window\'s rule 1 still holds and points here: a fresh draft is empty and its open() takes nothing', () => {
    expect(BOX_SRC).toContain('A fresh draft is EMPTY. Nothing fills it');
    expect(BOX_SRC).toContain('the one, separate door for filed code');
    t = boot();
    t.w.ycSnippetView.openPending();
    t.w.openCodeBox('return 1;', { code: 'x' });
    expect(t.d.querySelector('#ycCodeBox textarea').value).toBe('');
  });
});

describe('the view: what is shown, and that nothing runs on open', () => {
  test('who filed it (its own name, marked unverified), when, which version; the AI\'s claim labelled as a claim; the whole code; the warning', async () => {
    await opened();
    expect(t.q('#ysvTitle').textContent).toBe('Code filed by an AI connection');
    expect(t.q('.ysv-from').textContent).toBe('Filed by an AI connection of yours.');
    // the name stands alone on its own labelled line: no sentence of the page's is built around it
    expect(t.shown('.ysv-namewrap')).toBe(true);
    expect(t.q('.ysv-namewrap .ysv-label').textContent).toBe('The name it gave itself — its own word, not verified');
    expect(t.q('.ysv-name').textContent).toBe('Example AI');
    expect(t.q('.ysv-title').textContent).toBe('Close the Smith file');
    expect(t.q('.ysv-facts').textContent).toMatch(/^Filed .*2026.* · version 2 · 2 lines · 57 bytes$/);
    expect(t.q('.ysv-claimwrap .ysv-label').textContent).toBe('What the AI says it does — its own claim, not checked');
    expect(t.q('.ysv-claim').textContent).toBe('Sets the case status to Closed.\nNothing else.');
    expect(t.q('.ysv-code').tagName).toBe('PRE');
    expect(t.q('.ysv-code').textContent).toBe(CODE);
    expect(t.q('.ysv-code').isContentEditable).toBeFalsy();
    expect(t.d.querySelectorAll('#ycSnippetView textarea, #ycSnippetView input').length).toBe(0);   // read-only: nothing to type into
    expect(t.q('.ysv-warn:not(.ysv-hidden) span').textContent).toBe('If you press Run, this code runs as you, in the sealed box: whatever it asks YisraCase for is done with your access, sends included. '
      + 'Read it first. Run it only if you asked your AI app for exactly this. If you cannot tell what it does, do not run it — ask IT. A run that starts is recorded with its code.');
    expect(t.shown('.ysv-warn:not(.ysv-hidden)')).toBe(true);
    expect(['.ysv-run', '.ysv-discard', '.ysv-close'].map((s) => [t.q(s).textContent, t.shown(s)])).toEqual([['Run', true], ['Discard', true], ['Close', true]]);
    expect(['.ysv-stop', '.ysv-copy', '.ysv-newer', '.ysv-state', '.ysv-hidden', '.ysv-out'].map((s) => t.shown(s))).toEqual([false, false, false, false, false, false]);
  });

  test('a long code is shown whole (100,000 characters, none cut)', async () => {
    const long = Array.from({ length: 2000 }, (_, i) => '// line ' + i + ' ' + 'x'.repeat(38)).join('\n');
    await opened({ snippets: { 5: SNIP({ code: long }) } });
    expect(t.q('.ysv-code').textContent.length).toBe(long.length);
    expect(t.q('.ysv-code').textContent).toBe(long);
  });

  test('no name given: said so', async () => {
    for (const client_name of [null, '', '   ']) {
      await opened({ snippets: { 5: SNIP({ client_name }) } });
      expect(t.q('.ysv-from').textContent).toBe('Filed by an AI connection of yours. It gave no name.');
      expect([t.shown('.ysv-namewrap'), t.q('.ysv-name').textContent]).toEqual([false, '']);
      t.close(); t = null;
    }
  });

  test('NOTHING RUNS ON OPEN: one GET, no run opened, the box untouched — and Run is not focused, Enter and Ctrl/⌘+Enter do nothing', async () => {
    await opened();
    expect(t.log).toEqual([['apiSend', '/api/code-box/snippets/5', 'GET']]);
    expect(t.runs).toEqual([]);
    expect(t.d.activeElement).toBe(t.q('.ysv-box'));
    expect(t.d.activeElement).not.toBe(t.q('.ysv-run'));
    for (const target of [t.q('.ysv-box'), t.q('.ysv-code'), t.d.body]) {
      t.key(target, 'Enter');
      t.key(target, 'Enter', { ctrlKey: true });
      t.key(target, 'Enter', { metaKey: true });
      t.key(target, ' ');
    }
    await t.flush();
    expect(t.log).toHaveLength(1);
    expect(t.runs).toEqual([]);
    // Tab from the dialog goes to Close-the-view first; Run is the LAST stop
    t.key(t.q('.ysv-box'), 'Tab');
    expect(t.d.activeElement).toBe(t.q('.ysv-x'));
    const stops = [];
    for (let i = 0; i < 4; i++) { t.key(t.d.activeElement, 'Tab'); stops.push(t.d.activeElement.className); }
    expect(stops).toEqual(['ysv-code', 'ysv-btn ysv-discard', 'ysv-btn ysv-close', 'ysv-btn ysv-run']);
  });

  const KEYS = [['Enter'], [' '], ['Spacebar']];
  test.each(KEYS)('a key ON the Run button (%j): one deliberate press while it has the focus starts ONE run; the browser\'s own activation is cancelled; a held key starts nothing', async (k) => {
    await opened();
    const runBtn = t.q('.ysv-run');
    // not focused: a key event that names the button starts nothing (focus is the person's Tab or click)
    expect(t.key(runBtn, k).defaultPrevented).toBe(true);
    await t.flush();
    expect(t.runs).toEqual([]);
    runBtn.focus();
    // held down before the focus arrived, or with a modifier: nothing
    for (const init of [{ repeat: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }]) {
      expect(t.key(runBtn, k, init).defaultPrevented).toBe(true);
    }
    await t.flush();
    expect(t.runs).toEqual([]);
    // the press
    const down = t.key(runBtn, k);
    expect(down.defaultPrevented).toBe(true);                 // so the browser makes no click of its own from it
    expect(t.d.activeElement).toBe(t.q('.ysv-box'));          // the focus left Run as the run started
    // the same key still held, and its release, aimed at the button all the same
    t.key(runBtn, k, { repeat: true });
    t.key(runBtn, k, { repeat: true });
    expect(t.key(runBtn, k, {}, 'keyup').defaultPrevented).toBe(true);
    t.key(runBtn, k);                                          // a late second press on the unfocused button
    await t.flush();
    expect(t.log.filter((l) => l[1] === '/api/code-box/runs')).toHaveLength(1);
    expect(t.runs).toHaveLength(1);
    t.runs[0].finish({ value: 1 });
    await t.flush();
    // after the run: Run is enabled again and does NOT have the focus, so a key pressed now runs nothing
    expect([runBtn.disabled, t.d.activeElement === runBtn]).toEqual([false, false]);
    t.key(t.d.activeElement, k); t.key(t.d.activeElement, k, {}, 'keyup');
    await t.flush();
    expect(t.runs).toHaveLength(1);
  });

  test('a click leaves no focus on Run: Enter and Space after a mouse-started run start no second one', async () => {
    await opened();
    const runBtn = t.q('.ysv-run');
    runBtn.focus();                                            // what a mouse press does before its click
    runBtn.click();
    expect(t.d.activeElement).toBe(t.q('.ysv-box'));
    for (const k of ['Enter', ' ']) { t.key(t.d.activeElement, k); t.key(t.d.activeElement, k, {}, 'keyup'); }
    await t.flush();
    expect(t.runs).toHaveLength(1);
    t.runs[0].finish({ value: 1 });
    await t.flush();
    expect(t.d.activeElement).not.toBe(runBtn);
    for (const k of ['Enter', ' ']) { t.key(t.d.activeElement, k); t.key(t.d.activeElement, k, {}, 'keyup'); }
    await t.flush();
    expect(t.runs).toHaveLength(1);
  });

  test('Run pressed twice while the button is enabled is ONE run; "Open the newer version" pressed during a run opens nothing', async () => {
    await opened({ snippets: { 5: SNIP({ newer_id: 8 }), 8: SNIP({ id: 8 }) } });
    const runBtn = t.q('.ysv-run');
    runBtn.click();
    runBtn.disabled = false;                                   // as if the button's own disabling were not there
    runBtn.click();
    runBtn.disabled = false;
    runBtn.focus(); t.key(runBtn, 'Enter');
    await t.flush();
    expect(t.log.filter((l) => l[1] === '/api/code-box/runs')).toHaveLength(1);
    expect(t.runs).toHaveLength(1);
    const newer = t.q('.ysv-open-newer');
    newer.disabled = false;
    newer.click();
    await t.flush();
    expect(t.log.filter((l) => l[2] === 'GET')).toEqual([['apiSend', '/api/code-box/snippets/5', 'GET']]);
    expect([t.runs[0].stopped, t.q('.ysv-code').textContent]).toEqual([null, CODE]);
    t.runs[0].finish({ value: 1 });
    await t.flush();
    expect(t.runs).toHaveLength(1);
  });

  test('keys on the other buttons are the browser\'s own: this file runs nothing from them and cancels nothing', async () => {
    await opened();
    for (const sel of ['.ysv-close', '.ysv-discard', '.ysv-x', '.ysv-code']) {
      const n = t.q(sel); n.focus();
      expect([t.key(n, 'Enter').defaultPrevented, t.key(n, ' ').defaultPrevented, t.key(n, ' ', {}, 'keyup').defaultPrevented]).toEqual([false, false, false]);
    }
    await t.flush();
    expect(t.runs).toEqual([]);
  });

  test('everything from the snippet is TEXT: markup in the title, purpose, name and code makes no element', async () => {
    const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script><b>bold</b>';
    await opened({ snippets: { 5: SNIP({ title: evil, purpose: evil, client_name: evil, code: evil, reason: evil }) } });
    expect(t.q('.ysv-title').textContent).toBe(evil);
    expect(t.q('.ysv-claim').textContent).toBe(evil);
    expect(t.q('.ysv-code').textContent).toBe(evil);
    expect(t.q('.ysv-name').textContent).toBe(evil);
    expect(t.d.querySelectorAll('#ycSnippetView img, #ycSnippetView script, #ycSnippetView b').length).toBe(0);
    expect(t.w.__pwned).toBeUndefined();
  });

  test('control and direction-changing characters are made visible in the title, the purpose, the name and the code; the code that runs is untouched', async () => {
    const RLO = '\u202e', ZW = '\u200b', LRI = '\u2066', BEL = '\u0007', NUL = '\u0000', BOM = '\ufeff', LS = '\u2028';
    const code = 'if (ok' + RLO + ') {\n\treturn 1;' + ZW + '\r\n}' + LRI;
    await opened({ snippets: { 5: SNIP({ title: 'Safe' + RLO + 'gnp.exe' + NUL, purpose: 'one' + BEL + '\ntwo' + LS + BOM, client_name: 'Good\nAI' + RLO, code }) } });
    expect(t.q('.ysv-title').textContent).toBe('Safe⟨U+202E⟩gnp.exe⟨U+0000⟩');
    expect(t.q('.ysv-claim').textContent).toBe('one⟨U+0007⟩\ntwo⟨U+2028⟩⟨U+FEFF⟩');      // a line break in the purpose stays a line break
    expect(t.q('.ysv-name').textContent).toBe('Good⟨U+000A⟩AI⟨U+202E⟩');                  // a name is one line
    expect(t.q('.ysv-code').textContent).toBe('if (ok⟨U+202E⟩) {\n\treturn 1;⟨U+200B⟩\r\n}⟨U+2066⟩');
    expect(t.shown('.ysv-hidden')).toBe(true);
    expect(t.q('.ysv-hidden span').textContent).toBe('This code contains 3 hidden, direction-changing or unusual-space character(s). They are shown here as ⟨U+…⟩ so you can see them; treat code that hides characters as suspect.');
    for (const el of ['.ysv-title', '.ysv-claim', '.ysv-name', '.ysv-code']) expect(t.q(el).textContent).not.toMatch(/[\u202e\u200b\u2066\u0007\u0000\ufeff\u2028]/);
    expect(t.shown('.ysv-letters')).toBe(false);
    // Run sends the id; what the box is given is the server's text, hidden characters and all
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.runs[0].code).toBe(code);
  });

  test('a carriage return on its own is shown and counted; only \\r\\n is a line break', async () => {
    await opened({ snippets: { 5: SNIP({ code: '// x\rreturn 7' }) } });
    expect(t.q('.ysv-code').textContent).toBe('// x⟨U+000D⟩return 7');
    expect(t.q('.ysv-hidden span').textContent).toMatch(/^This code contains 1 hidden/);
    expect(t.q('.ysv-facts').textContent).toMatch(/ · 2 lines · /);          // an engine reads two lines there, and the count says so
    t.close(); t = null;
    await opened({ snippets: { 5: SNIP({ code: 'a\r\nb\r\r\nc\n\rd\r' }) } });
    expect(t.q('.ysv-code').textContent).toBe('a\r\nb⟨U+000D⟩\r\nc\n⟨U+000D⟩d⟨U+000D⟩');
    expect(t.q('.ysv-hidden span').textContent).toMatch(/^This code contains 3 hidden/);
  });

  // Every code point is written by number: none of these characters stands in this file.
  const cp = (n) => String.fromCodePoint(n);
  const MARKED = [
    0x00, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f,                                  // C0, DEL, C1
    0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x202f, 0x205f, 0x3000,                                // spaces that are not the ordinary one
    0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180e, 0x180f,                  // soft hyphen, joiner, fillers, Mongolian selectors
    0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x2060, 0x2061, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0x206a, 0x206f,
    0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0xfffa, 0xfffb,
    0x1d173, 0x1d17a, 0xe0000, 0xe0001, 0xe0020, 0xe0041, 0xe007f, 0xe0100, 0xe01ef,              // beyond the first 65,536: one character, one mark
  ];
  test.each(MARKED.map((n) => [n.toString(16).toUpperCase().padStart(4, '0'), n]))('U+%s is shown as its number and counted — in the code, the title, the purpose and the name', async (hex, n) => {
    const text = 'a' + cp(n) + 'b';
    await opened({ snippets: { 5: SNIP({ code: text, title: text, purpose: text, client_name: text }) } });
    const want = 'a⟨U+' + hex + '⟩b';
    expect(['.ysv-code', '.ysv-title', '.ysv-claim', '.ysv-name'].map((sel) => t.q(sel).textContent)).toEqual([want, want, want, want]);
    expect(t.shown('.ysv-hidden')).toBe(true);
    expect(t.q('.ysv-hidden span').textContent).toMatch(/^This code contains 1 hidden/);
  });

  test.each([[0x1f, 0x20], [0x7e, 0x7e], [0xa1, 0xa1], [0x1ff, 0x1ff], [0x2010, 0x2010], [0x2030, 0x2030], [0x205e, 0x205e], [0x2070, 0x2070], [0xfdff, 0xfdff], [0xfe10, 0xfe10], [0xfff8, 0xfff8], [0xfffc, 0xfffd],
    [0x1d172, 0x1d172], [0x1d17b, 0x1d17b], [0x1f600, 0x1f600], [0xe0080, 0xe0080], [0xe01f0, 0xe01f0]])('the neighbours are left as they are: U+%s', async (_first, n) => {
    const text = 'a' + cp(n) + 'b';
    await opened({ snippets: { 5: SNIP({ code: text }) } });
    expect(t.q('.ysv-code').textContent).toBe(text);
    expect(t.shown('.ysv-hidden')).toBe(false);
  });

  test('the count is by character: an astral one is one, a surrogate with no partner is shown, kept characters are not counted', () => {
    t = boot();
    const v = t.w.ycSnippetView;
    expect(JSON.parse(JSON.stringify(v._scan(cp(0xe0041) + cp(0xe0042) + '\n\t\r\n' + cp(0x1f600), '\n\t\r')))).toEqual({ text: '⟨U+E0041⟩⟨U+E0042⟩\n\t\r\n' + cp(0x1f600), n: 2 });
    expect(v._scan('x\ud800y').text).toBe('x⟨U+D800⟩y');
    expect(v._scan('\n\t').n).toBe(2);                         // nothing kept unless asked
    expect([v._lineCount(''), v._lineCount('a'), v._lineCount('a\n'), v._lineCount('a\r\nb'), v._lineCount('a\rb'), v._lineCount('a' + cp(0x2028) + 'b' + cp(0x2029) + 'c\n\rd')]).toEqual([0, 1, 2, 2, 2, 5]);
  });

  test('letters outside A–Z in the code: a second, separate line says so; none for plain code, and none for the title or purpose', async () => {
    const LETTERS = 'This code contains letters that are not plain A–Z. Letters from other alphabets can look exactly like English ones, so two names that look the same may be different names. Check names carefully.';
    for (const [code, want] of [['const p' + cp(0x430) + 'yee = 1;', true], ['const caf' + cp(0xe9) + ' = 1;', true], ['const ' + cp(0x1d4b6) + ' = 1;', true], ['const ' + cp(0xff41) + ' = 1;', true],
      [CODE, false], ['return "' + cp(0x1f600) + ' 100% — ok";', false], ['x = 1 + 2_000; // ' + cp(0x2192), false]]) {
      await opened({ snippets: { 5: SNIP({ code, title: 'caf' + cp(0xe9), purpose: 'p' + cp(0x430) + 'y' }) } });
      expect([code, t.shown('.ysv-letters')]).toEqual([code, want]);
      expect(t.q('.ysv-letters span').textContent).toBe(LETTERS);
      expect(t.q('.ysv-code').textContent).toBe(code);         // letters are not marked: the line is the warning
      expect(t.shown('.ysv-hidden')).toBe(false);
      t.close(); t = null;
    }
  });

  test('text from the snippet never rewrites the page\'s own sentence: `$&` and `{n}` in a name or code are inert', async () => {
    await opened({ snippets: { 5: SNIP({ client_name: "$& $' $` {name} {n}", code: '{n} $& ' + cp(0x200b) }) } });
    expect(t.q('.ysv-name').textContent).toBe("$& $' $` {name} {n}");
    expect(t.q('.ysv-from').textContent).toBe('Filed by an AI connection of yours.');
    expect(t.q('.ysv-hidden span').textContent).toMatch(/^This code contains 1 hidden/);
  });
});

describe('Run: the person\'s own press, the server\'s code, the sealed box', () => {
  test('the run is opened with the snippet id and mode sealed — NO code is posted — and the box runs what the server answered, with the run id', async () => {
    await opened();
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.log.slice(1)).toEqual([
      ['apiSend', '/api/code-box/runs', 'POST', { snippet_id: 5, mode: 'sealed' }],
      ['box.run', CODE, 9],
    ]);
    expect(Object.keys(t.runs[0].opts).sort()).toEqual(['onLog', 'runId']);
    expect(t.q('.ysv-status').textContent).toBe('Running…');
    expect([t.shown('.ysv-stop'), t.q('.ysv-run').disabled, t.q('.ysv-discard').disabled]).toEqual([true, true, true]);
    t.q('.ysv-run').click();                               // a second press while it runs: nothing
    await t.flush();
    expect(t.runs).toHaveLength(1);
    t.runs[0].opts.onLog('warn', ['from the box', { n: 1 }]);
    expect(t.q('.ysv-out').textContent).toBe('[warn] from the box {\n  "n": 1\n}\n');
    t.runs[0].finish({ ok: true, value: { status: 'Closed' }, calls: 1 });
    await t.flush();
    expect(t.q('.ysv-out').textContent).toBe('[warn] from the box {\n  "n": 1\n}\n\n{\n  "status": "Closed"\n}');
    expect(t.q('.ysv-out').classList.contains('is-error')).toBe(false);
    expect(t.q('.ysv-status').textContent).toMatch(/^Done in \d+ ms\.$/);
    expect([t.shown('.ysv-stop'), t.q('.ysv-run').disabled, t.shown('.ysv-copy')]).toEqual([false, false, true]);
    expect(t.log[t.log.length - 1]).toEqual(['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'success', duration_ms: expect.any(Number) }]);
  });

  test('the server\'s code is not the code on screen: NOTHING runs, the person is told, the run is closed as an error', async () => {
    await opened({ open: () => Promise.resolve({ status: 'success', run_id: 9, mode: 'sealed', snippet_id: 5, code: CODE + '\nawait apiSend("/api/mail/send","POST",{});' }) });
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.runs).toEqual([]);
    expect(t.q('.ysv-out').textContent).toBe('Not run: the code the server holds is not the code shown here. Close this and open the link again.');
    expect(t.q('.ysv-out').classList.contains('is-error')).toBe(true);
    expect(t.log[t.log.length - 1]).toEqual(['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'error', duration_ms: expect.any(Number) }]);
  });

  test.each([
    ['not sealed', { status: 'success', run_id: 9, snippet_id: 5, code: CODE }],
    ['mode page', { status: 'success', run_id: 9, mode: 'page', snippet_id: 5, code: CODE }],
    ['another snippet', { status: 'success', run_id: 9, mode: 'sealed', snippet_id: 6, code: CODE }],
    ['no snippet id', { status: 'success', run_id: 9, mode: 'sealed', code: CODE }],
    ['no code', { status: 'success', run_id: 9, mode: 'sealed', snippet_id: 5 }],
    ['no run id', { status: 'success', mode: 'sealed', snippet_id: 5, code: CODE }],
    ['not success', { status: 'error', run_id: 9, mode: 'sealed', snippet_id: 5, code: CODE }],
    ['nothing', null],
  ])('an answer that does not open a sealed run of THIS snippet (%s): nothing runs; a run the server did open is closed as an error', async (_n, answer) => {
    await opened({ open: () => Promise.resolve(answer) });
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.runs).toEqual([]);
    expect(t.q('.ysv-status').textContent).toBe('Not run: the run could not be recorded.');
    expect(t.q('.ysv-out').classList.contains('is-error')).toBe(true);
    const opens = answer && answer.status === 'success' && answer.run_id === 9;
    expect(t.log.filter((l) => /finish/.test(l[1]))).toEqual(opens ? [['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'error', duration_ms: 0 }]] : []);
    expect(t.q('.ysv-run').disabled).toBe(false);
  });

  test('the server refuses (no longer runnable, not a superuser): its words are shown and nothing runs', async () => {
    await opened({ open: () => Promise.reject(apiError(409, { status: 'error', code: 'snippet_not_runnable', message: 'The AI connection that filed this snippet is no longer active. It can no longer be run.' })) });
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.runs).toEqual([]);
    expect(t.q('.ysv-out').textContent).toBe('The AI connection that filed this snippet is no longer active. It can no longer be run.');
    t.close();
    await opened({ open: () => Promise.reject(apiError(403, { status: 'error', message: 'Sealed runs are not open to your account.' })) });
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.runs).toEqual([]);
    expect(t.q('.ysv-out').textContent).toMatch(/HTTP 403/);
    expect(t.q('.ysv-out').textContent).toContain('Sealed runs are not open to your account.');
  });

  test('Stop ends the run with the Code window\'s words; a thrown error and its line are shown', async () => {
    await opened();
    t.q('.ysv-run').click();
    await t.flush();
    t.q('.ysv-stop').click();
    await t.flush();
    expect(t.runs[0].stopped).toBe('stopped');
    expect(t.q('.ysv-out').textContent).toBe('Stopped.');
    expect(t.q('.ysv-status').textContent).toMatch(/^Stopped\. \(\d+ ms\)$/);
    expect(t.log[t.log.length - 1][3]).toEqual({ status: 'error', duration_ms: expect.any(Number) });
    t.q('.ysv-run').click();
    await t.flush();
    t.runs[1].finish({ ok: false, error: 'TypeError: x is null', killed: 'error', line: 2 });
    await t.flush();
    expect(t.q('.ysv-out').textContent).toBe('TypeError: x is null\n(line 2 of the code)');
    t.q('.ysv-run').click();
    await t.flush();
    t.runs[2].finish({ ok: false, killed: 'time limit' });
    await t.flush();
    expect(t.q('.ysv-out').textContent).toBe('Stopped: the time limit was reached.');
  });

  test('Copy output copies the whole output', async () => {
    await opened();
    const copied = [];
    Object.defineProperty(t.w.navigator, 'clipboard', { value: { writeText: (x) => { copied.push(x); return Promise.resolve(); } }, configurable: true });
    t.q('.ysv-run').click();
    await t.flush();
    t.runs[0].finish({ ok: true, value: 'all done' });
    await t.flush();
    expect(t.q('.ysv-copy').textContent).toBe('Copy output');
    t.q('.ysv-copy').click();
    await t.flush();
    expect(copied).toEqual(['all done']);
    expect(t.q('.ysv-status').textContent).toBe('Output copied.');
  });

  test('a completion that cannot be recorded does not hide the result or run anything again', async () => {
    await opened({ finish: () => Promise.reject(new Error('down')) });
    t.q('.ysv-run').click();
    await t.flush();
    t.runs[0].finish({ ok: true, value: 7 });
    await t.flush();
    expect(t.q('.ysv-out').textContent).toBe('7');
    expect(t.q('.ysv-status').textContent).toMatch(/^Done in \d+ ms\. Completion could not be recorded\.$/);
    expect(t.runs).toHaveLength(1);
  });
});

describe('who is shown Run (display only: the server decides)', () => {
  const noRun = async (opts, line) => {
    await opened(opts);
    expect(t.shown('.ysv-run')).toBe(false);
    expect(t.w.getComputedStyle(t.q('.ysv-run')).display).toBe('none');
    expect(t.shown('.ysv-state')).toBe(true);
    expect(t.q('.ysv-state').textContent).toBe(line);
    expect(t.q('.ysv-code').textContent).toBe(CODE);          // the code is still there to read
    t.q('.ysv-run').click();                                  // a hidden Run pressed by hand: nothing
    await t.flush();
    expect(t.log.filter((l) => l[1] === '/api/code-box/runs')).toEqual([]);
    expect(t.runs).toEqual([]);
  };
  const SU_ONLY = 'Running filed code is limited to superusers for now. You can read it here; it cannot be run from your account.';
  test('the server says may_run false (not a superuser): the code, and a line in place of Run — whatever role this page holds', () => noRun({ snippets: { 5: SNIP({ may_run: false }) } }, SU_ONLY));
  test.each([[1], ['true'], [null], [undefined], [{}]])('may_run must be exactly true: %p offers no Run', (v) => noRun({ snippets: { 5: SNIP({ may_run: v }) } }, SU_ONLY));
  test('a server that says nothing of may_run (one that predates it): no Run', async () => { const s = SNIP(); delete s.may_run; await noRun({ snippets: { 5: s } }, SU_ONLY); });
  test('under View-as, though the server says may_run', () => noRun({ viewAs: true }, SU_ONLY));
  test('the page\'s own idea of the person\'s roles is not asked: Run is offered on the server\'s word with no su role, and with no user loaded', async () => {
    for (const roles of ['staff', 'staff,super,suite', null]) {
      await opened({ roles });
      expect([String(roles), t.shown('.ysv-run'), t.shown('.ysv-state')]).toEqual([String(roles), true, false]);
      t.close(); t = null;
    }
    expect(VIEW_SRC).not.toMatch(/firmData|currentUser|\.roles\b/);
  });
  test('the sealed box is not on the page', () => noRun({ box: false }, 'Running is not available on this page.'));
  test('not runnable: the server\'s reason, no Run — for a superuser too', () => noRun({ snippets: { 5: SNIP({ runnable: false, reason: 'The AI connection that filed this snippet is no longer active. It can no longer be run.' }) } },
    'The AI connection that filed this snippet is no longer active. It can no longer be run.'));
  test('runnable must be exactly true', () => noRun({ snippets: { 5: SNIP({ runnable: 1, reason: null }) } }, 'This snippet can no longer be run.'));
  test('a discarded snippet: its reason, no Run and no Discard', async () => {
    await noRun({ snippets: { 5: SNIP({ runnable: false, withdrawn: true, reason: 'This snippet was discarded. It can no longer be run.' }) } }, 'This snippet was discarded. It can no longer be run.');
    expect(t.shown('.ysv-discard')).toBe(false);
  });
});

describe('the newer version, Discard, Close, and the one line for "no"', () => {
  test('a newer version exists: a line and a control that opens THAT one instead (the id the server gave)', async () => {
    await opened({ snippets: { 5: SNIP({ newer_id: 8 }), 8: SNIP({ id: 8, title: 'Close the Smith file (fixed)', version: 3, code: 'return 8;' }) } });
    expect(t.shown('.ysv-newer')).toBe(true);
    expect(t.q('.ysv-newer span').textContent).toBe('A newer version of this snippet has been filed.');
    expect(t.q('.ysv-open-newer').textContent).toBe('Open the newer version');
    t.q('.ysv-open-newer').click();
    await t.flush();
    expect(t.log).toEqual([['apiSend', '/api/code-box/snippets/5', 'GET'], ['apiSend', '/api/code-box/snippets/8', 'GET']]);
    expect(t.q('.ysv-title').textContent).toBe('Close the Smith file (fixed)');
    expect(t.q('.ysv-code').textContent).toBe('return 8;');
    expect(t.shown('.ysv-newer')).toBe(false);
    expect(t.runs).toEqual([]);                               // opening the newer one runs nothing either
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.log[2]).toEqual(['apiSend', '/api/code-box/runs', 'POST', { snippet_id: 8, mode: 'sealed' }]);
  });
  test('newer_id that is not a whole number above zero, or the snippet itself: no control', async () => {
    for (const newer_id of ['8', 0, -1, 5, 8.5, [8], {}]) {
      await opened({ snippets: { 5: SNIP({ newer_id }) } });
      expect([JSON.stringify(newer_id), t.shown('.ysv-newer')]).toEqual([JSON.stringify(newer_id), false]);
      t.close(); t = null;
    }
  });

  test('Discard asks first (Keep is the default); kept → nothing is sent', async () => {
    await opened({ swal: { isConfirmed: false } });
    t.q('.ysv-discard').click();
    await t.flush();
    expect(t.swalCalls).toEqual([{ icon: 'warning', titleText: 'Discard this snippet?', text: 'It will no longer be offered to run. This cannot be undone.',
      showCancelButton: true, confirmButtonText: 'Discard', cancelButtonText: 'Keep', focusCancel: true }]);
    expect(t.log).toHaveLength(1);
    expect([t.shown('.ysv-run'), t.q('.ysv-discard').disabled]).toEqual([true, false]);
  });
  test('Discard confirmed: withdrawn on the server, then no Run and no Discard, and the line says so', async () => {
    await opened();
    t.q('.ysv-discard').click();
    await t.flush();
    expect(t.log[1]).toEqual(['apiSend', '/api/code-box/snippets/5/withdraw', 'POST', {}]);
    expect([t.shown('.ysv-run'), t.shown('.ysv-discard'), t.shown('.ysv-warn:not(.ysv-hidden)')]).toEqual([false, false, false]);
    expect(t.q('.ysv-state').textContent).toBe('Discarded. This snippet can no longer be run.');
    expect(t.q('.ysv-code').textContent).toBe(CODE);
    t.q('.ysv-run').click();
    await t.flush();
    expect(t.log).toHaveLength(2);
  });
  test('Discard that fails: said, and the snippet is as it was', async () => {
    await opened({ withdrawAnswer: () => Promise.reject(new Error('down')) });
    t.q('.ysv-discard').click();
    await t.flush();
    expect(t.q('.ysv-status').textContent).toBe('The snippet could not be discarded.');
    expect([t.shown('.ysv-run'), t.shown('.ysv-discard'), t.q('.ysv-discard').disabled]).toEqual([true, true, false]);
  });

  test('Close (the button, the ✕, Escape) hides the view, empties it and gives focus back; a running snippet is stopped', async () => {
    for (const how of ['.ysv-close', '.ysv-x', 'Escape']) {
      await opened();
      t.q('.ysv-run').click();
      await t.flush();
      if (how === 'Escape') t.key(t.q('.ysv-box'), 'Escape'); else t.q(how).click();
      await t.flush();
      expect([how, t.root().hidden, t.w.ycSnippetView.isOpen(), t.runs[0].stopped]).toEqual([how, true, false, 'stopped']);
      expect([t.q('.ysv-code').textContent, t.q('.ysv-out').textContent, t.q('.ysv-claim').textContent]).toEqual(['', '', '']);
      expect(t.d.activeElement).toBe(t.d.getElementById('behind'));
      t.close(); t = null;
    }
  });

  test('a key aimed behind the open view never reaches the page; one aimed at a SweetAlert does', async () => {
    await opened();
    let heard = 0;
    t.d.addEventListener('keydown', () => { heard++; });
    t.key(t.d.getElementById('behind'), 'k', { ctrlKey: true });
    expect(heard).toBe(0);
    const sw = t.d.createElement('div'); sw.className = 'swal2-container'; const inp = t.d.createElement('input'); sw.appendChild(inp); t.d.body.appendChild(sw);
    t.key(inp, 'a');
    expect(heard).toBe(1);
    t.key(t.q('.ysv-code'), 'k', { ctrlKey: true });          // typed inside: stops at the view's root
    expect(heard).toBe(1);
  });

  test('"no" is one line, whatever the cause: another person\'s, a missing id, the switch off', async () => {
    await opened({ snippets: {} });
    expect(t.q('.ysv-msg').textContent).toBe('No snippet opens from this link for your account. A link opens for the person whose AI connection filed it, and for people that person has named.');
    expect(['.ysv-run', '.ysv-discard', '.ysv-code', '.ysv-warn', '.ysv-copy'].map((s) => t.shown(s))).toEqual([false, false, false, false, false]);
    expect(t.shown('.ysv-close')).toBe(true);
    t.q('.ysv-run').click();
    t.q('.ysv-discard').click();
    await t.flush();
    expect(t.log).toHaveLength(1);
  });
  test('a failure that is not a 404, and an answer that is not this snippet: "could not be loaded", nothing shown', async () => {
    for (const snippets of [{ 5: new Error('network') }, { 5: SNIP({ id: 6 }) }, { 5: SNIP({ code: null }) }, { 5: apiError(500, {}) }]) {
      await opened({ snippets });
      expect(t.q('.ysv-msg').textContent).toBe('The snippet could not be loaded. Close this and open the link again.');
      expect([t.shown('.ysv-run'), t.shown('.ysv-code')]).toEqual([false, false]);
      t.close(); t = null;
    }
  });
});

describe('the view\'s styles (source: jsdom lays nothing out)', () => {
  const css = VIEW_SRC.slice(VIEW_SRC.indexOf('var CSS = ['), VIEW_SRC.indexOf("].join('\\n');"));
  test('every rule is scoped by the view\'s id, so no class rule of the page (dark mode\'s `button` rule included) outranks it', () => {
    const selectors = css.split('\n').map((l) => l.trim().replace(/^'/, '')).filter((l) => /\{/.test(l) && !/^@media/.test(l) && !/^\/\//.test(l)).map((l) => l.slice(0, l.indexOf('{')));
    expect(selectors.length).toBeGreaterThan(30);
    for (const s of selectors) for (const part of s.split(',')) expect(part.trim()).toMatch(/^#ycSnippetView\b/);
  });
  test('colours come from the theme\'s variables only (light and dark alike)', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}[;, )]|rgba?\(|hsla?\(|:\s*(white|black|red|gray|grey)\b/);
    expect(css.match(/(?:^|[ ;{])(?:background|color|border-color|border(?:-left|-top|-bottom)?): ([^;]+);/g).filter((d) => !/var\(--|transparent|: 0;/.test(d))).toEqual([]);
    expect(css).toMatch(/background: var\(--surface\)/);
  });
  test('code wraps, so none of it is off to the right of the screen; the block scrolls; the dialog is never wider than the page', () => {
    expect(css).toMatch(/#ycSnippetView pre\.ysv-code \{[^}]*max-height: 40vh;[^}]*overflow: auto;[^}]*white-space: pre-wrap; overflow-wrap: anywhere;/);
    expect(css).toMatch(/#ycSnippetView \.ysv-box \{[^}]*max-width: 100%;/);
    expect(css).toMatch(/#ycSnippetView \.ysv-body \{[^}]*min-width: 0;[^}]*overflow-x: hidden;[^}]*overflow-y: auto;/);
    expect(css).toMatch(/#ycSnippetView \.ysv-body > \* \{[^}]*max-width: 100%;/);
    expect(css).toMatch(/#ycSnippetView \.ysv-foot \{[^}]*flex-wrap: wrap;/);
    expect(css).toMatch(/@media \(max-width: 768px\)/);
  });
  test('hidden means hidden, whatever display a rule sets', () => {
    for (const s of ['#ycSnippetView[hidden]', '#ycSnippetView .ysv-body > [hidden]', '#ycSnippetView .ysv-btn[hidden]', '#ycSnippetView pre.ysv-out[hidden]']) {
      expect(css).toContain(s + ' { display: none; }');
    }
  });
});

// ── Casey's read (snippet box S3; ref/MCP_OAUTH_DESIGN.md §13.5) ────────────
describe('Casey\'s read of the code: a panel of text above the code, and a tick-box that can only add a step', () => {
  const RV = (status, over = {}) => ({ status, verdict: status, summary: 'Reads case 5 and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads the case' }], concerns: status === 'ok' ? [] : ['A path is built at run time.'], reviewed_at: '2026-12-27T10:00:00.000Z', ...over });
  const FINE = 'Written by an AI that read the code. Code can be written to fool it, so this does not replace reading the code yourself.';
  const ACK_DANGER = 'Casey flagged this code. I have read it myself and want to run it anyway.';
  const ACK_NONE = 'Casey could not read this code. I have read it myself and want to run it.';
  const WORDS = { ok: 'Casey did not notice a problem.', caution: 'Casey is unsure about parts of this code.', danger: 'Casey thinks this code may be harmful or is trying to mislead.', none: 'Casey could not read this code.', loading: 'Casey is reading the code…' };
  const panel = () => ({
    shown: t.shown('.ysv-reviewwrap'), title: t.q('.ysv-reviewwrap > .ysv-label').textContent, cls: t.q('.ysv-review').className, verdict: t.q('.ysv-rv-verdict').textContent,
    summary: t.shown('.ysv-rv-summary') ? t.q('.ysv-rv-summary').textContent : null,
    calls: t.shown('.ysv-rv-calls') ? Array.from(t.q('.ysv-rv-calls').children).map((n) => n.textContent) : null,
    concerns: t.shown('.ysv-rv-concerns') ? Array.from(t.q('.ysv-rv-concerns').children).map((n) => n.textContent) : null,
    fine: t.shown('.ysv-rv-fine') ? t.q('.ysv-rv-fine').textContent : null,
  });
  const gate = () => ({ tick: t.shown('.ysv-ack'), text: t.q('.ysv-ack span').textContent, ticked: t.q('.ysv-ack input').checked, run: t.shown('.ysv-run'), runDisabled: t.q('.ysv-run').disabled });
  const tick = () => { t.q('.ysv-ack input').click(); };
  const posts = () => t.log.filter((l) => l[1] === '/api/code-box/snippets/5/review');
  const runPosts = () => t.log.filter((l) => l[1] === '/api/code-box/runs').map((l) => l[3]);
  const deferred = () => { let resolve; let reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };

  test('OFF (the server says nothing of a review): no panel, no tick-box, no request for one, and Run posts exactly what it posted before', async () => {
    await opened();
    expect([t.q('.ysv-reviewwrap'), t.q('.ysv-ack'), t.q('.ysv-run').disabled]).toEqual([null, null, false]);   // not hidden: not in the page
    expect(t.d.querySelectorAll('#ycSnippetView input, #ycSnippetView label').length).toBe(0);
    expect(t.log).toEqual([['apiSend', '/api/code-box/snippets/5', 'GET']]);
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed' }]);
    t.close();
    // review_enabled must be exactly true: a server that sends a review without it is not believed
    for (const enabled of [undefined, false, 1, 'true', null]) {
      t = boot();
      const real = t.w.apiSend;
      t.w.apiSend = (u, m, p) => real(u, m, p).then((a) => (m === 'GET' ? { ...a, review_enabled: enabled, review: RV('danger') } : a));
      t.w.ycSnippetView.openPending(); await t.flush();
      expect([String(enabled), t.shown('.ysv-reviewwrap'), t.shown('.ysv-ack'), t.q('.ysv-run').disabled]).toEqual([String(enabled), false, false, false]);
      t.close();
    }
    t = null;
  });

  test.each(['ok', 'caution', 'danger'])('a review the server already holds (%s): its exact words, the summary, what it calls, the concerns, and the line under it — with no request for another', async (status) => {
    await opened({ rv: { get: RV(status) } });
    expect(panel()).toEqual({
      shown: true, title: 'Casey\'s read of this code', cls: 'ysv-review is-' + status, verdict: WORDS[status],
      summary: 'Reads case 5 and returns its status.', calls: ['GET /api/cases/5 — reads the case'],
      concerns: status === 'ok' ? null : ['A path is built at run time.'], fine: FINE,
    });
    expect(t.q('.ysv-rv-sub').textContent).toBe('What it calls');
    expect(posts()).toEqual([]);
    expect(t.log).toEqual([['apiSend', '/api/code-box/snippets/5', 'GET']]);
    // above the code, below the warning; the code is all still there
    const order = Array.from(t.q('.ysv-body').children).map((n) => n.className);
    expect(order.indexOf('ysv-reviewwrap')).toBeLessThan(order.indexOf('ysv-codewrap'));
    expect(order.indexOf('ysv-reviewwrap')).toBeGreaterThan(order.indexOf('ysv-warn'));
    expect([t.shown('.ysv-warn'), t.q('.ysv-code').textContent]).toEqual([true, CODE]);
    expect(t.d.activeElement).toBe(t.q('.ysv-box'));                         // still never Run, never the tick-box
  });

  test('ok and caution add no step: no tick-box, Run enabled, and the run is posted without an acknowledgement', async () => {
    for (const status of ['ok', 'caution']) {
      await opened({ rv: { get: RV(status) } });
      expect(gate()).toEqual({ tick: false, text: '', ticked: false, run: true, runDisabled: false });
      t.q('.ysv-run').click(); await t.flush();
      expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed' }]);
      t.close(); t = null;
    }
  });

  test('danger: a tick-box above the buttons, NOT ticked; Run is disabled until the person ticks it; the tick is sent as review_ack and is good for one run', async () => {
    await opened({ rv: { get: RV('danger') } });
    expect(gate()).toEqual({ tick: true, text: ACK_DANGER, ticked: false, run: true, runDisabled: true });
    const foot = Array.from(t.q('.ysv-foot').children);
    expect(foot[0]).toBe(t.q('.ysv-ack'));                                   // first in the foot: above the buttons
    expect(t.q('.ysv-ack').tagName).toBe('LABEL');
    expect(t.q('.ysv-ack input').type).toBe('checkbox');
    // disabled means disabled: a click, and Enter / Space on it, start nothing
    t.q('.ysv-run').click(); t.q('.ysv-run').focus(); t.key(t.q('.ysv-run'), 'Enter'); t.key(t.q('.ysv-run'), ' ');
    await t.flush();
    expect(runPosts()).toEqual([]);
    // …and the button's state is not the only thing between an unticked box and a run: with the attribute taken off
    // behind the view's back, a press still starts nothing
    t.q('.ysv-run').disabled = false;
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([]);
    expect(t.runs).toHaveLength(0);
    tick();
    expect(gate()).toMatchObject({ ticked: true, runDisabled: false });
    tick();                                                                  // and unticking takes it back
    expect(gate()).toMatchObject({ ticked: false, runDisabled: true });
    tick();
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed', review_ack: 'danger' }]);
    expect(t.runs).toHaveLength(1);
    expect(t.q('.ysv-ack input').checked).toBe(false);                       // cleared when the run started
    t.runs[0].finish({ value: 1 }); await t.flush();
    expect(gate()).toEqual({ tick: true, text: ACK_DANGER, ticked: false, run: true, runDisabled: true });   // a second run needs its own tick
    t.q('.ysv-run').click(); await t.flush();
    expect(t.runs).toHaveLength(1);
  });

  test('no review yet: the view asks for one ONCE, says Casey is reading, keeps Run disabled meanwhile — then shows what came back', async () => {
    const d = deferred();
    await opened({ rv: { get: null, post: () => d.p } });
    expect(posts()).toEqual([['apiSend', '/api/code-box/snippets/5/review', 'POST', {}]]);
    expect(panel()).toEqual({ shown: true, title: 'Casey\'s read of this code', cls: 'ysv-review is-loading', verdict: WORDS.loading, summary: null, calls: null, concerns: null, fine: FINE });
    expect(gate()).toEqual({ tick: false, text: '', ticked: false, run: true, runDisabled: true });
    expect(t.q('.ysv-code').textContent).toBe(CODE);                         // the code is readable while Casey reads
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([]);
    d.resolve({ status: 'success', review: RV('caution') }); await t.flush();
    expect(panel()).toMatchObject({ cls: 'ysv-review is-caution', verdict: WORDS.caution, summary: 'Reads case 5 and returns its status.' });
    expect(gate()).toEqual({ tick: false, text: '', ticked: false, run: true, runDisabled: false });
    expect(posts()).toHaveLength(1);
  });

  test.each([
    ['the server says failed', () => Promise.resolve({ status: 'success', review: { status: 'failed', reviewed_at: null } })],
    ['the hourly limit', () => Promise.reject(apiError(429, { status: 'error', code: 'snippet_review_limit' }))],
    ['a server error', () => Promise.reject(apiError(500, { status: 'error' }))],
    ['the network', () => Promise.reject(new Error('Failed to fetch'))],
    ['an answer that is not a review', () => Promise.resolve({ status: 'success', review: { status: 'ok' } })],
    ['an answer with a status nobody defined', () => Promise.resolve({ status: 'success', review: { ...RV('ok'), status: 'approved' } })],
    ['nothing', () => Promise.resolve(null)],
  ])('no review to show (%s): "Casey could not read this code", and Run needs the person\'s tick, sent as review_ack none', async (_n, post) => {
    await opened({ rv: { get: null, post } });
    expect(panel()).toEqual({ shown: true, title: 'Casey\'s read of this code', cls: 'ysv-review is-none', verdict: WORDS.none, summary: null, calls: null, concerns: null, fine: FINE });
    expect(gate()).toEqual({ tick: true, text: ACK_NONE, ticked: false, run: true, runDisabled: true });
    tick();
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed', review_ack: 'none' }]);
  });

  test('another request holds the review (202 pending): the view reads again every 5 seconds on its own clock and shows the review when it is there', async () => {
    let answers = [{ status: 'pending' }, { status: 'pending' }, RV('danger')];
    await opened({ clock: true, rv: { get: () => (t && t.log.filter((l) => l[2] === 'GET').length > 1 ? answers.shift() : null), post: () => Promise.resolve({ status: 'pending', review: { status: 'pending' } }) } });
    const reads = () => t.log.filter((l) => l[2] === 'GET').length;
    expect([reads(), panel().verdict, gate().runDisabled]).toEqual([1, WORDS.loading, true]);
    await t.time.advance(4999);
    expect(reads()).toBe(1);                                                 // not before its time
    await t.time.advance(1);
    expect([reads(), panel().verdict]).toEqual([2, WORDS.loading]);
    await t.time.advance(5000);
    expect([reads(), panel().verdict]).toEqual([3, WORDS.loading]);
    await t.time.advance(5000);
    expect([reads(), panel().verdict]).toEqual([4, WORDS.danger]);
    expect(gate()).toEqual({ tick: true, text: ACK_DANGER, ticked: false, run: true, runDisabled: true });
    await t.time.advance(600000);                                            // settled: nothing more is read, ever
    expect([reads(), posts().length, t.time.waiting()]).toEqual([4, 1, 0]);
    answers = null;
  });

  test('BOUNDED: a review that stays pending is read at most 14 times, then the view falls to "could not read" — Run is never blocked for good', async () => {
    await opened({ clock: true, rv: { get: () => ({ status: 'pending' }), post: () => Promise.resolve({ status: 'pending' }) } });
    const reads = () => t.log.filter((l) => l[2] === 'GET').length;
    await t.time.advance(14 * 5000 - 1);
    expect([reads(), panel().verdict, gate().runDisabled]).toEqual([14, WORDS.loading, true]);
    await t.time.advance(1);
    expect([reads(), panel().verdict]).toEqual([15, WORDS.none]);            // the open's own read + 14
    expect(gate()).toEqual({ tick: true, text: ACK_NONE, ticked: false, run: true, runDisabled: true });
    await t.time.advance(3600000);
    expect([reads(), t.time.waiting()]).toEqual([15, 0]);
    tick();
    expect(gate().runDisabled).toBe(false);
  });

  test('BOUNDED: a request that never answers ends after 90 seconds in "could not read"; an answer that comes later changes nothing', async () => {
    const d = deferred();
    await opened({ clock: true, rv: { get: null, post: () => d.p } });
    await t.time.advance(89999);
    expect([panel().verdict, gate().runDisabled, gate().tick]).toEqual([WORDS.loading, true, false]);
    await t.time.advance(1);
    expect(panel().verdict).toBe(WORDS.none);
    expect(gate()).toEqual({ tick: true, text: ACK_NONE, ticked: false, run: true, runDisabled: true });
    tick();
    d.resolve({ status: 'success', review: RV('ok') }); await t.flush();
    expect(panel().verdict).toBe(WORDS.none);
    expect(gate()).toMatchObject({ tick: true, ticked: true, runDisabled: false });
    expect(t.time.waiting()).toBe(0);
  });

  test('a read that fails while waiting, or that shows the review failed, ends the wait at once', async () => {
    for (const second of [new Error('offline'), { status: 'failed', reviewed_at: null }, null]) {
      let n = 0;
      await opened({ clock: true, rv: { get: () => (n++ ? second : null), post: () => Promise.resolve({ status: 'pending' }) } });
      await t.time.advance(5000);
      expect([String(second), panel().verdict, t.time.waiting()]).toEqual([String(second), WORDS.none, 0]);
      t.close(); t = null;
    }
  });

  test('EVERYTHING THE REVIEWER WROTE IS TEXT: markup makes no element, hidden and direction-changing characters are shown, and what is not text is not drawn', async () => {
    const hostile = RV('ok', {
      summary: '<img src=x onerror="window.__hit=1"><script>window.__hit=2</script> safe to run\u202e',
      calls: [
        { method: 'GET', path: '/api/cases/5\u200b<b>x</b>', what: 'reads\u2066 it <a href="https://evil.example.test">click</a>' },
        { method: '<i>DELETE</i>', path: '/api/users', what: 'w' },
        { method: 'POST', path: ['/api/x'], what: { toString: () => '<u>x</u>' } },
        'GET /api/y', null,
      ],
      concerns: ['<svg onload="window.__hit=3">', 'zero\u200bwidth', 5, null, { c: 1 }],
    });
    await opened({ rv: { get: hostile } });
    const p = panel();
    expect(p.summary).toBe('<img src=x onerror="window.__hit=1"><script>window.__hit=2</script> safe to run⟨U+202E⟩');
    expect(p.calls).toEqual([
      'GET /api/cases/5⟨U+200B⟩<b>x</b> — reads⟨U+2066⟩ it <a href="https://evil.example.test">click</a>',
      '? /api/users — w',
      'POST  — ',
    ]);
    expect(p.concerns).toEqual(['<svg onload="window.__hit=3">', 'zero⟨U+200B⟩width']);
    expect(t.root().querySelectorAll('img, script, svg, a, b, u, iframe, form').length).toBe(0);
    expect(t.root().querySelector('.ysv-reviewwrap').querySelectorAll('img, script, svg, a, b, i, u, iframe, form, input, button').length).toBe(0);
    expect(t.w.__hit).toBeUndefined();
    expect(p.verdict).toBe(WORDS.ok);                                        // the verdict line is this page's words, whatever the summary says
  });

  test('more than the server may send is not drawn: 30 calls and 10 concerns at most', async () => {
    await opened({ rv: { get: RV('caution', { calls: Array.from({ length: 45 }, (_, i) => ({ method: 'GET', path: '/api/c/' + i, what: 'w' })), concerns: Array.from({ length: 25 }, (_, i) => 'c' + i) }) } });
    expect([panel().calls.length, panel().concerns.length]).toEqual([30, 10]);
    t.close();
    await opened({ rv: { get: RV('ok', { calls: [] }) } });
    expect(panel().calls).toEqual(['Casey listed no calls.']);
  });

  test('the tick never outlives what it was given for: cleared when the view is redrawn (Discard), when another snippet opens, and when it is closed', async () => {
    await opened({ snippets: { 5: SNIP({ newer_id: 7 }), 7: SNIP({ id: 7, title: 'Newer' }) }, rv: { get: RV('danger') } });
    tick();
    expect(gate()).toMatchObject({ ticked: true, runDisabled: false });
    t.q('.ysv-open-newer').click(); await t.flush();
    expect(t.q('.ysv-title').textContent).toBe('Newer');
    expect(gate()).toEqual({ tick: true, text: ACK_DANGER, ticked: false, run: true, runDisabled: true });
    tick();
    const kept = { box: t.q('.ysv-ack input'), wrap: t.q('.ysv-reviewwrap'), verdict: t.q('.ysv-rv-verdict'), summary: t.q('.ysv-rv-summary'), calls: t.q('.ysv-rv-calls') };
    t.q('.ysv-close').click();
    expect(kept.box.checked).toBe(false);
    expect([kept.verdict.textContent, kept.summary.textContent, kept.calls.children.length]).toEqual(['', '', 0]);   // the last review is not left behind
    expect([kept.wrap.isConnected, kept.box.isConnected, t.q('.ysv-ack')]).toEqual([false, false, null]);            // nor in the page at all
    t.close();
    await opened({ rv: { get: RV('danger') } });
    tick();
    t.q('.ysv-discard').click(); await t.flush();
    expect(t.q('.ysv-ack input').checked).toBe(false);
    expect([t.shown('.ysv-ack'), t.shown('.ysv-run'), panel().verdict]).toEqual([false, false, WORDS.danger]);   // discarded: no Run, no tick; the review stays readable
  });

  test('the tick-box is the person\'s: this file never ticks it, never focuses it, and Enter on it runs nothing; Tab reaches it before the buttons, Run last', async () => {
    expect(VIEW_SRC.match(/\.checked\s*=(?!=)/g).length).toBeGreaterThan(2);
    expect(VIEW_SRC).not.toMatch(/\.checked\s*=(?!=)\s*(?!false\b)\S/);     // every assignment is `= false`
    expect(VIEW_SRC).not.toMatch(/ack\.(focus|click)\(/);
    await opened({ rv: { get: RV('danger') } });
    const ackBox = t.q('.ysv-ack input');
    ackBox.focus();
    t.key(ackBox, 'Enter'); t.key(ackBox, ' ');
    await t.flush();
    expect([ackBox.checked, runPosts().length]).toEqual([false, 0]);
    tick();
    t.key(ackBox, 'Enter'); await t.flush();
    expect(runPosts()).toEqual([]);                                          // ticked, and Enter on the tick-box still runs nothing
    const order = [];
    t.q('.ysv-x').focus();
    for (let i = 0; i < 6; i++) { t.key(t.d.activeElement, 'Tab'); order.push(t.d.activeElement.className); }
    expect(order).toEqual(['ysv-code', 'ysv-ack-box', 'ysv-btn ysv-discard', 'ysv-btn ysv-close', 'ysv-btn ysv-run', 'ysv-x']);
  });

  test('someone who is not shown Run sees the review and no tick-box; a snippet that cannot be run and has no review is not sent for one', async () => {
    await opened({ snippets: { 5: SNIP({ may_run: false }) }, rv: { get: RV('danger') } });
    expect([panel().verdict, t.shown('.ysv-ack'), t.shown('.ysv-run')]).toEqual([WORDS.danger, false, false]);
    t.close();
    await opened({ snippets: { 5: SNIP({ runnable: false, reason: 'This snippet was discarded. It can no longer be run.', withdrawn: true }) }, rv: { get: null, post: () => Promise.resolve({ status: 'success', review: RV('ok') }) } });
    expect([t.shown('.ysv-reviewwrap'), posts().length]).toEqual([false, 0]);
    t.close();
    // …but a review it already has is shown
    await opened({ snippets: { 5: SNIP({ runnable: false, reason: 'x', withdrawn: true }) }, rv: { get: RV('caution') } });
    expect([panel().verdict, t.shown('.ysv-ack'), posts().length]).toEqual([WORDS.caution, false, 0]);
  });

  test('the server refuses a run for want of an acknowledgement the view did not ask for: its words are shown, nothing runs, and the review is read again', async () => {
    let now = RV('ok');
    await opened({ rv: { get: () => now }, open: () => Promise.reject(apiError(409, { status: 'error', code: 'snippet_review_ack_required', review_ack: 'danger', message: 'Casey flagged this code. Open the snippet, read the code yourself, and tick the box there to run it anyway.' })) });
    expect(gate()).toMatchObject({ tick: false, runDisabled: false });
    now = RV('danger');
    t.q('.ysv-run').click(); await t.flush();
    expect(t.runs).toHaveLength(0);
    expect(t.q('.ysv-out').textContent).toBe('Casey flagged this code. Open the snippet, read the code yourself, and tick the box there to run it anyway.');
    expect(panel().verdict).toBe(WORDS.danger);
    expect(gate()).toEqual({ tick: true, text: ACK_DANGER, ticked: false, run: true, runDisabled: true });
  });

  test('the word "safe" is in none of the view\'s own strings, and the panel\'s styles keep long paths inside the screen', () => {
    const T_SRC = VIEW_SRC.slice(VIEW_SRC.indexOf('var T = Object.freeze({'), VIEW_SRC.indexOf('var VERDICT_TEXT'));
    expect(T_SRC.length).toBeGreaterThan(2000);
    expect(T_SRC).toMatch(/rvFine:/);
    expect(T_SRC).not.toMatch(/safe/i);
    const css = VIEW_SRC.slice(VIEW_SRC.indexOf('var CSS = ['), VIEW_SRC.indexOf("].join('\\n');"));
    expect(css).toMatch(/#ycSnippetView \.ysv-review \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/#ycSnippetView \.ysv-rv-m, #ycSnippetView \.ysv-rv-p \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/#ycSnippetView \.ysv-ack \{[^}]*flex: 1 1 100%;[^}]*overflow-wrap: anywhere;/);
    expect(css).toContain('#ycSnippetView .ysv-ack[hidden] { display: none; }');
    expect(css).toContain('#ycSnippetView .ysv-review > [hidden] { display: none; }');
  });
});

// ── another person's snippet (snippet box S4; ref/MCP_OAUTH_DESIGN.md §13.6) ─
describe('a snippet filed for someone else, opened by a person that owner named', () => {
  const RV = (status) => ({ status, verdict: status, summary: 'Reads case 5 and returns its status.', calls: [], concerns: status === 'ok' ? [] : ['A path is built at run time.'], reviewed_at: '2026-12-27T10:00:00.000Z' });
  const THEIRS = (over = {}) => SNIP({ mine: false, owner_name: 'Olive Owner', ...over });
  const ACK = { danger: 'Casey flagged this code. I have read it myself and want to run it anyway.', none: 'Casey could not read this code. I have read it myself and want to run it.' };
  const runPosts = () => t.log.filter((l) => l[1] === '/api/code-box/runs').map((l) => l[3]);
  const hold = () => t.q('.ysv-hold');                 // the sentence S4 first shipped with: gone
  const box = () => (t.shown('.ysv-ack') ? [t.q('.ysv-ack span').textContent, t.q('.ysv-ack input').checked, t.q('.ysv-run').disabled] : null);

  test('the first line says whose AI connection filed it and that a run is the reader\'s own; there is no Discard; the warning does not speak of "your AI app"', async () => {
    await opened({ snippets: { 5: THEIRS() }, rv: { get: RV('ok') } });
    expect(t.q('.ysv-from').textContent).toBe('Filed by the AI connection of Olive Owner. That person may not have seen this code. You run it as yourself, with your own access.');
    expect(Array.from(t.q('.ysv-body').children).filter((n) => !n.hidden)[0]).toBe(t.q('.ysv-from'));          // the first thing shown
    expect([t.shown('.ysv-discard'), t.shown('.ysv-run'), t.shown('.ysv-close'), t.q('.ysv-code').textContent]).toEqual([false, true, true, CODE]);
    expect(t.q('.ysv-warn:not(.ysv-hidden) span').textContent).toBe('If you press Run, this code runs as you, in the sealed box: whatever it asks YisraCase for is done with your access, sends included. '
      + 'Read it first. Run it only if you know what it is for. If you cannot tell what it does, do not run it — ask IT. A run that starts is recorded with its code.');
    // a hidden Discard pressed by hand: nothing is asked, nothing is sent
    t.q('.ysv-discard').click(); await t.flush();
    expect([t.swalCalls.length, t.log.filter((l) => /withdraw/.test(l[1])).length]).toEqual([0, 0]);
    // the owner's own view of the same snippet is what it was
    t.close();
    await opened({ rv: { get: RV('ok') } });
    expect([t.q('.ysv-from').textContent, t.shown('.ysv-discard')]).toEqual(['Filed by an AI connection of yours.', true]);
    expect(t.q('.ysv-warn:not(.ysv-hidden) span').textContent).toContain('Run it only if you asked your AI app for exactly this.');
  });

  test('the owner\'s name is TEXT: markup makes no element, hidden characters are shown, `$&` rewrites nothing; no name → "another person"', async () => {
    const name = '<img src=x onerror=alert(1)><b>Olive</b> $& {n} \u202Eevil';
    await opened({ snippets: { 5: THEIRS({ owner_name: name }) } });
    expect(t.q('.ysv-from').textContent).toBe('Filed by the AI connection of <img src=x onerror=alert(1)><b>Olive</b> $& {n} ⟨U+202E⟩evil. That person may not have seen this code. You run it as yourself, with your own access.');
    expect(t.d.querySelectorAll('#ycSnippetView img, #ycSnippetView b').length).toBe(0);
    expect(t.q('.ysv-from').children.length).toBe(0);
    for (const owner_name of ['', '   ', null, undefined, 7, ['Olive'], { name: 'x' }]) {
      t.close();
      await opened({ snippets: { 5: THEIRS({ owner_name }) } });
      expect([JSON.stringify(owner_name), t.q('.ysv-from').textContent]).toEqual([JSON.stringify(owner_name), 'Filed by the AI connection of another person. That person may not have seen this code. You run it as yourself, with your own access.']);
    }
  });

  test('`mine` must be exactly false: anything else is the owner\'s view', async () => {
    for (const mine of [true, 0, null, 'false', undefined]) {
      await opened({ snippets: { 5: SNIP({ mine, owner_name: 'Olive Owner' }) } });
      expect([String(mine), t.q('.ysv-from').textContent, t.shown('.ysv-discard')]).toEqual([String(mine), 'Filed by an AI connection of yours.', true]);
      t.close(); t = null;
    }
  });

  test('Run is offered on the server\'s may_run alone; without it, a line of their own in its place — never the superusers sentence', async () => {
    await opened({ snippets: { 5: THEIRS({ may_run: false }) }, rv: { get: RV('ok') } });
    expect([t.shown('.ysv-run'), t.shown('.ysv-state'), t.q('.ysv-state').textContent, hold()]).toEqual([false, true, 'You can read this code here. Running it is not open to your account.', null]);
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([]);
    t.close();
    await opened({ snippets: { 5: THEIRS() }, viewAs: true, rv: { get: RV('ok') } });
    expect([t.shown('.ysv-run'), t.q('.ysv-state').textContent]).toEqual([false, 'You can read this code here. Running it is not open to your account.']);
    t.close();
    await opened({ snippets: { 5: THEIRS({ runnable: false, may_run: false, reason: 'This snippet was discarded. It can no longer be run.', withdrawn: true }) } });
    expect([t.shown('.ysv-run'), t.q('.ysv-state').textContent, hold()]).toEqual([false, 'This snippet was discarded. It can no longer be run.', null]);
  });

  test.each(['ok', 'caution'])('Casey\'s read is %s: Run is enabled, no tick-box — and the run is posted WITHOUT review_ack and runs the server\'s code', async (status) => {
    await opened({ snippets: { 5: THEIRS() }, rv: { get: RV(status) } });
    expect([t.shown('.ysv-run'), t.q('.ysv-run').disabled, t.shown('.ysv-ack'), hold()]).toEqual([true, false, false, null]);
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed' }]);
    expect(t.runs.map((r) => [r.code, r.opts.runId])).toEqual([[CODE, 9]]);
  });

  test('flagged, or could not be read: the SAME tick-box and words the owner gets; Run stays off until the reader ticks; the tick is sent as review_ack and lasts one run', async () => {
    const cases = [
      ['danger', { get: RV('danger') }, 'danger'],
      ['the read failed', { get: { status: 'failed', reviewed_at: null }, post: () => Promise.resolve({ status: 'success', review: { status: 'failed', reviewed_at: null } }) }, 'none'],
      ['the request for a read failed', { get: null, post: () => Promise.reject(new Error('down')) }, 'none'],
    ];
    for (const [what, rv, word] of cases) {
      await opened({ snippets: { 5: THEIRS() }, rv });
      expect([what, t.shown('.ysv-run'), box(), hold()]).toEqual([what, true, [ACK[word], false, true], null]);
      t.q('.ysv-run').disabled = false;                 // even with the attribute taken off by hand, an unticked box posts nothing
      t.q('.ysv-run').click();
      t.q('.ysv-run').focus(); t.key(t.q('.ysv-run'), 'Enter');
      await t.flush();
      expect([what, runPosts(), t.runs.length]).toEqual([what, [], 0]);
      t.q('.ysv-ack input').click();
      expect([what, box()]).toEqual([what, [ACK[word], true, false]]);
      t.q('.ysv-run').click(); await t.flush();
      expect([what, runPosts(), t.runs.map((r) => r.code)]).toEqual([what, [{ snippet_id: 5, mode: 'sealed', review_ack: word }], [CODE]]);
      expect([what, t.q('.ysv-ack input').checked]).toEqual([what, false]);      // one tick is one run
      t.close(); t = null;
    }
  });

  test('Casey\'s read off (the server says nothing of it): no panel, no tick-box, Run enabled, and the run carries no review_ack — as for the owner', async () => {
    await opened({ snippets: { 5: THEIRS() } });
    expect([t.shown('.ysv-run'), t.q('.ysv-run').disabled, box(), hold(), t.q('.ysv-review')]).toEqual([true, false, null, null, null]);
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed' }]);
  });

  test('a tick with nothing to answer is never sent: on an ok read a box ticked by hand is cleared and the run carries no review_ack', async () => {
    await opened({ snippets: { 5: THEIRS() }, rv: { get: RV('ok') } });
    const input = t.q('.ysv-ack input');
    input.checked = true;
    input.dispatchEvent(new t.w.Event('change', { bubbles: true }));
    expect(input.checked).toBe(false);
    t.q('.ysv-run').click(); await t.flush();
    expect(runPosts()).toEqual([{ snippet_id: 5, mode: 'sealed' }]);
    expect(VIEW_SRC.split('review_ack: need').length).toBe(2);       // the ONE place the word is sent, for the owner and a named person alike
  });

  test('while Casey is reading: Run waits and no box is shown yet; then ok enables it, and anything else brings the tick-box', async () => {
    for (const [answer, shown] of [[RV('ok'), null], [RV('danger'), [ACK.danger, false, true]], [null, [ACK.none, false, true]]]) {
      let resolve; const p = new Promise((r) => { resolve = r; });
      await opened({ snippets: { 5: THEIRS() }, rv: { get: null, post: () => p } });
      expect([t.q('.ysv-rv-verdict').textContent, t.q('.ysv-run').disabled, box()]).toEqual(['Casey is reading the code…', true, null]);
      expect(t.log.filter((l) => l[1] === '/api/code-box/snippets/5/review')).toHaveLength(1);       // a named person's view asks for the read too
      resolve(answer ? { status: 'success', review: answer } : { status: 'success', review: { status: 'failed', reviewed_at: null } });
      await t.flush();
      expect([box(), t.q('.ysv-run').disabled, hold()]).toEqual([shown, shown !== null, null]);
      t.close(); t = null;
    }
  });

  test('the server refuses the run because the review moved on: its words are shown, nothing runs, the review is read again and the tick-box appears', async () => {
    let now = RV('ok');
    const msg = 'Casey flagged this code. Open the snippet, read the code yourself, and tick the box there to run it anyway.';
    await opened({ snippets: { 5: THEIRS() }, rv: { get: () => now }, open: () => Promise.reject(apiError(409, { status: 'error', code: 'snippet_review_ack_required', review_ack: 'danger', message: msg })) });
    expect([t.q('.ysv-run').disabled, box()]).toEqual([false, null]);
    now = RV('danger');
    t.q('.ysv-run').click(); await t.flush();
    expect(t.runs).toHaveLength(0);
    expect(t.q('.ysv-out').textContent).toBe(msg);
    expect(box()).toEqual([ACK.danger, false, true]);
  });

  test('nothing of the sentence S4 first shipped with is left: no element, no rule, no text, no code for the retired refusal', async () => {
    await opened({ snippets: { 5: THEIRS() }, rv: { get: RV('danger') } });
    expect(t.d.querySelector('.ysv-hold')).toBeNull();
    expect(VIEW_SRC).not.toMatch(/ysv-hold|ownerOnly|heldForOwner|snippet_review_owner_only|until Casey has read it/);
  });
});
