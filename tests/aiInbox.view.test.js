// tests/aiInbox.view.test.js
//
// "From your AI", slice B: the list and the one-time notice (public/js/ycAiInbox.js; ref/MCP_OAUTH_DESIGN.md §16.2).
//
// The module runs in a JSDOM page and is driven through its RENDERED controls: every press is a real event on the
// button, radio or link a person would press. Stand-ins: the shell's apiSend (scripted per route, every call
// recorded; a call no test scripted fails the test), window.ycSessionWho (who the session is), window.Swal (the
// Dismiss question), setInterval / clearInterval (recorded, so the ten-minute poll is stepped by hand and nothing
// waits in wall clock), Date.now and document.visibilityState. Real: public/js/ycHiddenText.js, and
// public/js/ycCodeBox.js, loaded so a test can see that nothing ever opens or fills the Code window.
//
// The shell half pins the call sites in public/index.html on source and runs the lifted functions (ycSessionWho,
// logout, ycLeaveHeldPage) with recording stand-ins. Every wait is bounded. Every name, address and title here is
// made up.

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SRC = read('public/js/ycAiInbox.js');
const HIDDEN_SRC = read('public/js/ycHiddenText.js');
const CODEBOX_SRC = read('public/js/ycCodeBox.js');
const VG_SRC = read('public/js/versionGuard.js');
const INDEX = read('public/index.html');
const REGISTRY = read('public/js/featureRegistry.js');

const POLL_MS = 600000;
const LIST = 'GET /api/ai-inbox';
const NEW = 'GET /api/ai-inbox/new';
const NOTICED = 'POST /api/ai-inbox/noticed';
const FLAG = 'POST /api/ai-inbox/flag';

const unhandled = [];
const onUnhandled = (e) => { unhandled.push(String((e && e.stack) || e)); };
beforeAll(() => { process.on('unhandledRejection', onUnhandled); });
afterAll(() => { process.removeListener('unhandledRejection', onUnhandled); });
beforeEach(() => { unhandled.length = 0; });

const apiError = (status, body) => Object.assign(new Error((body && body.message) || 'HTTP ' + status), { name: 'ApiError', status, body: body || {} });
const defer = () => { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; };
const ok = (o) => Object.assign({ status: 'success' }, o);

const pages = [];
afterEach(() => { while (pages.length) { try { pages.pop().close(); } catch (_) { } } });

function boot({ who = { sub: '6', viewAs: false }, swal = true, vg = null, codeBox = false } = {}) {
  const jsdomErrors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => jsdomErrors.push(String(e && e.message)));
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><button id="launch">launch</button><input id="behind"></body></html>',
    { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://app.example.test/?files=c1', virtualConsole: vc });
  const w = dom.window, d = w.document;
  pages.push(w);
  const pageErrors = [];
  w.addEventListener('error', (e) => { pageErrors.push(String(e.message)); });
  const state = { who, now: 1000000, vis: 'visible', confirm: true };
  w.ycSessionWho = () => state.who;
  w.Date.now = () => state.now;
  Object.defineProperty(d, 'visibilityState', { configurable: true, get: () => state.vis });
  const intervals = [];
  w.setInterval = (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length; };
  w.clearInterval = (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true; };
  const calls = [];
  const unrouted = [];
  const routes = {};
  w.apiSend = function (url, method, body) {
    const key = method + ' ' + url;
    calls.push(arguments.length > 2 ? [key, JSON.parse(JSON.stringify(body))] : [key]);
    const h = routes[key];
    if (!h) { unrouted.push(key); return Promise.reject(new Error('unrouted ' + key)); }
    try { return Promise.resolve(h(body)); } catch (e) { return Promise.reject(e); }
  };
  const swals = [];
  if (swal) w.Swal = { fire: (o) => { swals.push(o); return Promise.resolve({ isConfirmed: state.confirm }); } };
  const confirms = [];
  w.confirm = (text) => { confirms.push(text); return state.confirm; };
  // the two views: nothing here may call them
  const viewCalls = [];
  const spy = (name) => new Proxy({}, { get: (_, k) => (...a) => { viewCalls.push([name, String(k), a]); } });
  w.ycSnippetView = spy('ycSnippetView');
  w.ycDraftView = spy('ycDraftView');
  if (vg) w.VersionGuard = vg(d);
  w.eval(HIDDEN_SRC);
  if (codeBox) { jest.spyOn(w.console, 'log').mockImplementation(() => {}); w.eval(CODEBOX_SRC); }
  w.eval(SRC);
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
  const root = () => d.getElementById('ycAiInbox');
  const q = (s) => root().querySelector(s);
  const rows = () => [...root().querySelectorAll('.yai-item')];
  const row = (kind, id) => root().querySelector(`.yai-item[data-kind="${kind}"][data-id="${id}"]`);
  const press = (node) => {
    if (!node) throw new Error('press: no such control');
    const ev = new w.MouseEvent('click', { bubbles: true, cancelable: true });
    return node.dispatchEvent(ev);
  };
  const key = (node, k, o) => node.dispatchEvent(new w.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, o)));
  const toast = () => d.getElementById('ycAiToast');
  const of = (k) => calls.filter((c) => c[0] === k);
  const active = () => intervals.filter((i) => !i.cleared);
  const t = { w, d, state, calls, routes, unrouted, swals, confirms, viewCalls, intervals, active, flush, root, q, rows, row, press, key, toast, of, pageErrors, jsdomErrors,
    on: (k, h) => { routes[k] = h; },
    close: () => w.close() };
  return t;
}
function expectQuiet(t) {
  expect(t.pageErrors).toEqual([]);
  expect(unhandled).toEqual([]);
  expect(t.unrouted).toEqual([]);
}
const openList = async (t, items, more) => {
  t.on(LIST, () => ok({ items, more: more === true }));
  if (!t.routes[NOTICED]) t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
  expect(t.w.ycAiInbox.open()).toBe(true);
  await t.flush();
};

const SNIP = { kind: 'snippet', id: 7, title: 'Close the two stale tasks', app: 'Example Desk AI', filed_at: '2026-12-30T15:12:00.000Z', channel: null, review_status: 'caution', runnable: true, noticed: false, flagged: false, may_discard: true };
const DEAD = { kind: 'snippet', id: 8, title: 'Old helper', app: null, filed_at: '2026-12-29T10:00:00.000Z', channel: null, review_status: null, runnable: false, noticed: true, flagged: false, may_discard: true };
const MAIL = { kind: 'draft', id: 9, title: 'Your appointment on Tuesday', app: 'Example Desk AI', filed_at: '2026-12-30T16:00:00.000Z', channel: 'email', review_status: null, runnable: null, noticed: true, flagged: false, may_discard: true };
const TEXT = { kind: 'draft', id: 10, title: 'Text message', app: 'Example Desk AI', filed_at: '2026-12-30T16:05:00.000Z', channel: 'sms', review_status: null, runnable: null, noticed: false, flagged: false, may_discard: true };
const NAMED = { kind: 'snippet', id: 11, title: 'Named to me', app: 'Other Example App', filed_at: '2026-12-28T09:00:00.000Z', channel: null, review_status: 'ok', runnable: true, noticed: true, flagged: false, may_discard: false };
const WASFLAGGED = { kind: 'snippet', id: 12, title: 'Flagged before', app: 'Other Example App', filed_at: '2026-12-27T09:00:00.000Z', channel: null, review_status: 'danger', runnable: true, noticed: true, flagged: true, may_discard: false };

const text = (n) => (n ? n.textContent : null);
const acts = (r) => [...r.querySelectorAll('.yai-acts > *')].map((n) => n.textContent);

// ─────────────────────────────────────────────────────────────────────────
describe('the API', () => {
  test('frozen, five functions that take nothing, and the page call the launcher makes', () => {
    const t = boot();
    const api = t.w.ycAiInbox;
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.keys(api).sort()).toEqual(['POLL_MS', 'close', 'isOpen', 'open', 'start', 'stop']);
    expect(['open', 'close', 'isOpen', 'start', 'stop'].map((k) => api[k].length)).toEqual([0, 0, 0, 0, 0]);
    expect(api.POLL_MS).toBe(POLL_MS);
    expect(typeof t.w.openAiInbox).toBe('function');
    expect(t.w.openAiInbox.length).toBe(0);
    expect(t.d.getElementById('ycAiInbox')).toBe(null);   // nothing is drawn until it is opened
    expect(t.calls).toEqual([]);                          // and nothing is asked on load
    expect(t.intervals).toEqual([]);
  });

  test('the source: nothing is written as markup, and neither view nor the Code window is named in the code', () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\s\/\/ .*$/, '')).join('\n');
    expect(code.length).toBeGreaterThan(5000);
    for (const word of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'ycCodeBox', 'openCodeBox', 'ycSnippetView', 'ycDraftView', 'openPending', 'localStorage', 'sessionStorage', 'AUTH_STATE']) {
      expect([word, code.includes(word)]).toEqual([word, false]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the list', () => {
  test('every kind of row: what it says and which actions it offers', async () => {
    const t = boot();
    await openList(t, [SNIP, DEAD, MAIL, TEXT, NAMED, WASFLAGGED]);
    expect(t.w.ycAiInbox.isOpen()).toBe(true);
    expect(t.root().hidden).toBe(false);
    expect(text(t.q('h2'))).toBe('From your AI');
    expect(text(t.q('.yai-msg'))).toBe('');
    expect(t.q('.yai-more').hidden).toBe(true);
    expect(t.rows().map((r) => [r.getAttribute('data-kind'), r.getAttribute('data-id')])).toEqual([['snippet', '7'], ['snippet', '8'], ['draft', '9'], ['draft', '10'], ['snippet', '11'], ['snippet', '12']]);

    const a = t.row('snippet', 7);
    expect(text(a.querySelector('.yai-kind'))).toBe('Code');
    expect(a.querySelector('.yai-new').hidden).toBe(false);
    expect(text(a.querySelector('.yai-new'))).toBe('New');
    expect(text(a.querySelector('.yai-title'))).toBe('Close the two stale tasks');
    expect(text(a.querySelector('.yai-app'))).toBe('The name the app gave itself (not verified): Example Desk AI');
    expect(text(a.querySelector('.yai-app-name'))).toBe('Example Desk AI');
    expect(text(a.querySelector('.yai-facts'))).toMatch(/^Filed .*2026.* · Casey is unsure about parts of it$/);
    expect(a.querySelector('.yai-note').hidden).toBe(true);
    expect(acts(a)).toEqual(['Open', 'Dismiss', 'Flag']);

    const b = t.row('snippet', 8);
    expect(b.querySelector('.yai-new').hidden).toBe(true);
    expect(text(b.querySelector('.yai-app'))).toBe('The app gave no name.');
    expect(b.querySelector('.yai-app-name')).toBe(null);
    expect(text(b.querySelector('.yai-facts'))).toMatch(/^Filed [^·]*$/);                  // no review word: none is shown
    expect(b.querySelector('.yai-note').hidden).toBe(false);
    expect(text(b.querySelector('.yai-note'))).toBe('Its connection is no longer active.');
    expect(acts(b)).toEqual(['Open', 'Dismiss', 'Flag']);

    expect(text(t.row('draft', 9).querySelector('.yai-kind'))).toBe('Email draft');
    expect(t.row('draft', 9).querySelector('.yai-note').hidden).toBe(true);                // runnable null is not "not runnable"
    expect(text(t.row('draft', 10).querySelector('.yai-kind'))).toBe('Text message draft');
    expect(t.row('draft', 10).querySelector('.yai-new').hidden).toBe(false);

    const n = t.row('snippet', 11);
    expect(text(n.querySelector('.yai-facts'))).toMatch(/ · Casey did not notice a problem$/);
    expect(acts(n)).toEqual(['Open', 'Flag']);                                             // not theirs to discard

    const f = t.row('snippet', 12);
    expect(text(f.querySelector('.yai-facts'))).toMatch(/ · Casey thinks it may be harmful or misleading$/);
    expect(text(f.querySelector('.yai-note'))).toBe('You flagged this item. It is still open to its owner.');
    expect(acts(f)).toEqual(['Open']);
    expectQuiet(t);
  });

  test('a review word this page has no sentence for, and a draft with a channel it does not know, say nothing false', async () => {
    const t = boot();
    await openList(t, [{ ...SNIP, review_status: 'pending' }, { ...SNIP, id: 70, review_status: 'failed' }, { ...SNIP, id: 71, review_status: 'constructor' }, { ...MAIL, channel: 'fax' }]);
    for (const id of [7, 70, 71]) expect([id, text(t.row('snippet', id).querySelector('.yai-facts'))]).toEqual([id, expect.stringMatching(/^Filed [^·]*$/)]);
    expect(text(t.row('draft', 9).querySelector('.yai-kind'))).toBe('Message draft');
    expectQuiet(t);
  });

  test('a review word and "not runnable" are a snippet\'s: a draft that carries them says neither', async () => {
    const t = boot();
    await openList(t, [{ ...MAIL, review_status: 'danger', runnable: false }]);
    const r = t.row('draft', 9);
    expect(text(r.querySelector('.yai-facts'))).toMatch(/^Filed [^·]*$/);
    expect([r.querySelector('.yai-note').hidden, text(r.querySelector('.yai-note'))]).toEqual([true, '']);
    expectQuiet(t);
  });

  test('the page call the launcher makes opens the list', async () => {
    const t = boot();
    t.on(LIST, () => ok({ items: [], more: false }));
    expect(t.w.openAiInbox()).toBe(undefined);
    await t.flush();
    expect([t.w.ycAiInbox.isOpen(), text(t.q('.yai-msg'))]).toEqual([true, 'Nothing from your AI apps is waiting for you.']);
    expectQuiet(t);
  });

  test('a list answer that arrives after the list was closed draws nothing and tells the server nothing', async () => {
    const t = boot();
    const first = defer();
    t.on(LIST, () => first.p);
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    expect(t.w.ycAiInbox.open()).toBe(true);
    await t.flush();
    t.w.ycAiInbox.close();
    first.res(ok({ items: [SNIP], more: true }));
    await t.flush();
    expect([t.w.ycAiInbox.isOpen(), t.rows().length, t.q('.yai-more').hidden]).toEqual([false, 0, true]);
    expect(t.of(NOTICED)).toEqual([]);
    expectQuiet(t);
  });

  test('Open is the item\'s own link, in a new tab; pressing it asks nothing, calls neither view and leaves the Code window empty and shut', async () => {
    const t = boot({ codeBox: true });
    await openList(t, [SNIP, MAIL]);
    const links = t.rows().map((r) => r.querySelector('a.yai-open'));
    expect(links.map((a) => [a.getAttribute('href'), a.target, a.rel, a.textContent])).toEqual([
      ['/?snippet=7', '_blank', 'noopener', 'Open'], ['/?draft=9', '_blank', 'noopener', 'Open']]);
    const before = t.calls.length;
    for (const a of links) expect(t.press(a)).toBe(true);    // not cancelled: the browser follows the link, nothing else does
    await t.flush();
    expect(t.calls.length).toBe(before);
    expect(t.viewCalls).toEqual([]);
    expect([t.w.ycCodeBox.isOpen(), t.w.ycCodeBox.hasSession(), t.d.getElementById('ycCodeBox')]).toEqual([false, false, null]);
    expect(t.w.location.href).toBe('https://app.example.test/?files=c1');   // this page stays where it is
    expect(t.w.ycAiInbox.isOpen()).toBe(true);
    expect(t.pageErrors).toEqual([]);
  });

  test('a title and an app name are text: markup in them draws nothing, and hidden characters are shown', async () => {
    const t = boot();
    const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>';
    await openList(t, [{ ...SNIP, title: evil, app: '<b onclick="window.__pwned=3">Example</b>\u202Egnp.exe' }]);
    const r = t.row('snippet', 7);
    expect(text(r.querySelector('.yai-title'))).toBe(evil);
    expect(text(r.querySelector('.yai-app-name'))).toBe('<b onclick="window.__pwned=3">Example</b>\u27e8U+202E\u27e9gnp.exe');
    expect(t.root().querySelectorAll('img, script, b, [onclick], [onerror]').length).toBe(0);
    expect(t.w.__pwned).toBe(undefined);
    // and the flag dialog shows the same title as text
    t.press(r.querySelector('.yai-flagbtn'));
    expect(text(t.q('.yai-flag-what'))).toBe(evil);
    expect(t.root().querySelectorAll('img, script, b').length).toBe(0);
    expectQuiet(t);
  });

  test('an item this page cannot name is left out: no address is ever built from anything but a known kind and a whole number', async () => {
    const t = boot();
    await openList(t, [{ ...SNIP, id: '7' }, { ...SNIP, id: 0 }, { ...SNIP, id: 1.5 }, { ...SNIP, id: -3 }, { ...SNIP, kind: 'toString' }, { ...SNIP, kind: 'page', id: 3 }, null, 'x', { ...SNIP, id: 44 }]);
    expect(t.rows().map((r) => r.querySelector('a').getAttribute('href'))).toEqual(['/?snippet=44']);
    expect(t.of(NOTICED)).toEqual([[NOTICED, { items: [{ kind: 'snippet', id: 44 }] }]]);
    expectQuiet(t);
  });

  test('no title is said so; the empty list is one sentence; "more" is said', async () => {
    const t = boot();
    await openList(t, [{ ...SNIP, title: '   ' }], true);
    expect(text(t.row('snippet', 7).querySelector('.yai-title'))).toBe('(no title)');
    expect(t.q('.yai-more').hidden).toBe(false);
    expect(text(t.q('.yai-more'))).toBe('Only the newest items are shown. There are more.');
    t.on(LIST, () => ok({ items: [], more: false }));
    t.press(t.q('.yai-refresh'));
    await t.flush();
    expect(t.rows()).toEqual([]);
    expect(text(t.q('.yai-msg'))).toBe('Nothing from your AI apps is waiting for you.');
    expect(t.q('.yai-more').hidden).toBe(true);
    expect(t.of(LIST).length).toBe(2);
    expectQuiet(t);
  });

  test.each([
    [404, 'This list is your own, on your own sign-in. It is not available in this session.'],
    [429, 'Too many requests. Wait a minute, then press Refresh.'],
    [503, 'The list is not available on this server right now. Try again later.'],
    [500, 'The list could not be loaded. Press Refresh to try again.'],
  ])('the list answers %i: one plain sentence, no rows, Refresh usable', async (status, sentence) => {
    const t = boot();
    t.on(LIST, () => { throw apiError(status, { status: 'error', message: '<b>server words</b>' }); });
    expect(t.w.ycAiInbox.open()).toBe(true);
    expect(text(t.q('.yai-msg'))).toBe('Loading…');
    expect(t.q('.yai-refresh').disabled).toBe(true);
    await t.flush();
    expect(text(t.q('.yai-msg'))).toBe(sentence);
    expect(t.rows()).toEqual([]);
    expect(t.q('.yai-refresh').disabled).toBe(false);
    expect(t.of(NOTICED)).toEqual([]);
    expectQuiet(t);
  });

  test('an answer that is not the list is "could not be loaded"', async () => {
    const t = boot();
    for (const bad of [null, { status: 'error', items: [SNIP] }, { status: 'success', items: 'x' }, { status: 'success' }]) {
      t.on(LIST, () => bad);
      t.w.ycAiInbox.open();
      await t.flush();
      expect(text(t.q('.yai-msg'))).toBe('The list could not be loaded. Press Refresh to try again.');
      expect(t.rows()).toEqual([]);
    }
    expectQuiet(t);
  });

  test('what the list shows as new is told to the server once it is drawn: exactly those, 50 at a call, and never when nothing is new', async () => {
    const t = boot();
    const many = [];
    for (let i = 1; i <= 60; i++) many.push({ ...SNIP, id: 100 + i, noticed: false });
    await openList(t, [MAIL, ...many, DEAD]);
    const sent = t.of(NOTICED).map((c) => c[1].items);
    expect(sent.map((x) => x.length)).toEqual([50, 10]);
    expect(sent.flat()).toEqual(many.map((x) => ({ kind: 'snippet', id: x.id })));
    // read again: the same items are not sent a second time
    t.press(t.q('.yai-refresh'));
    await t.flush();
    expect(t.of(NOTICED).length).toBe(2);
    const t2 = boot();
    await openList(t2, [MAIL, DEAD]);
    expect(t2.of(NOTICED)).toEqual([]);
    expectQuiet(t); expectQuiet(t2);
  });

  test('a "noticed" that fails says nothing and changes nothing on the page', async () => {
    const t = boot();
    t.on(NOTICED, () => { throw apiError(500); });
    await openList(t, [SNIP]);
    expect(t.rows().length).toBe(1);
    expect(text(t.q('.yai-msg'))).toBe('');
    expect(t.pageErrors).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  test('under View-as nothing is asked and the sentence says why; signed out, nothing opens at all', async () => {
    const t = boot({ who: { sub: '6', viewAs: true } });
    expect(t.w.ycAiInbox.open()).toBe(true);
    await t.flush();
    expect(text(t.q('.yai-msg'))).toBe('This list is your own, on your own sign-in. It is not available in this session.');
    t.press(t.q('.yai-refresh'));
    await t.flush();
    expect(t.calls).toEqual([]);
    const out = boot({ who: null });
    expect(out.w.ycAiInbox.open()).toBe(false);
    out.w.openAiInbox();
    await out.flush();
    expect(out.calls).toEqual([]);
    expect(out.w.ycAiInbox.isOpen()).toBe(false);
    expect(out.d.getElementById('ycAiInbox')).toBe(null);
    expectQuiet(t); expectQuiet(out);
  });

  test('Close, the corner x and Esc close it and give the focus back; Tab stays inside; a key aimed behind it is stopped', async () => {
    const t = boot();
    t.d.getElementById('launch').focus();
    await openList(t, [SNIP]);
    expect(t.d.activeElement).toBe(t.q('.yai-box'));
    // Tab walks the list's own controls, round and round
    const seen = [];
    for (let i = 0; i < 7; i++) { t.key(t.d.activeElement, 'Tab'); seen.push(t.d.activeElement.className || t.d.activeElement.id); }
    expect(new Set(seen).size).toBe(6);
    expect(seen[6]).toBe(seen[0]);
    for (const c of seen) expect(t.root().querySelector('.' + c.split(' ').pop())).not.toBe(null);
    // Shift+Tab walks back: from the first control to the last
    t.q('.yai-x').focus();
    t.key(t.d.activeElement, 'Tab', { shiftKey: true });
    expect(t.d.activeElement).toBe(t.q('.yai-close'));
    t.key(t.d.activeElement, 'Tab');
    expect(t.d.activeElement).toBe(t.q('.yai-x'));
    // a key typed IN the list is heard by nothing behind it
    let through = 0;
    const hear = () => { through++; };
    t.d.addEventListener('keydown', hear);
    t.key(t.q('.yai-x'), 'a');
    t.d.removeEventListener('keydown', hear);
    expect(through).toBe(0);
    // Esc that ends a composition (an IME) is not Close
    t.key(t.q('.yai-box'), 'Escape', { isComposing: true });
    expect(t.w.ycAiInbox.isOpen()).toBe(true);
    // a key typed on something behind the list
    const behind = t.d.getElementById('behind');
    let heard = 0;
    t.d.body.addEventListener('keydown', () => { heard++; });
    t.key(behind, 'a');
    expect(heard).toBe(0);
    t.press(t.q('.yai-close'));
    expect([t.w.ycAiInbox.isOpen(), t.root().hidden, t.d.activeElement.id]).toEqual([false, true, 'launch']);
    expect(t.rows()).toEqual([]);                              // nothing of the list is left in the page
    t.key(behind, 'a');
    expect(heard).toBe(1);                                     // the guard went with the list
    await openList(t, [SNIP]);
    t.press(t.q('.yai-x'));
    expect(t.w.ycAiInbox.isOpen()).toBe(false);
    await openList(t, [SNIP]);
    t.key(t.q('.yai-box'), 'Escape');
    expect(t.w.ycAiInbox.isOpen()).toBe(false);
    expectQuiet(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('Dismiss', () => {
  test('asks first, by the kind; Keep sends nothing', async () => {
    const t = boot();
    await openList(t, [SNIP, MAIL]);
    t.state.confirm = false;
    t.press(t.row('snippet', 7).querySelector('.yai-dismiss'));
    await t.flush();
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    expect(t.swals.map((s) => [s.titleText, s.text, s.confirmButtonText, s.cancelButtonText, s.focusCancel, s.html])).toEqual([
      ['Discard this snippet?', 'Close the two stale tasks — It will no longer be offered to run. This cannot be undone.', 'Discard', 'Keep', true, undefined],
      ['Discard this draft?', 'Your appointment on Tuesday — It can no longer be sent from its link. Discarding does not take back a message that already went out. This cannot be undone.', 'Discard', 'Keep', true, undefined]]);
    expect(t.calls.filter((c) => /withdraw|discard/.test(c[0]))).toEqual([]);
    expect(acts(t.row('snippet', 7))).toEqual(['Open', 'Dismiss', 'Flag']);
    expect(t.row('snippet', 7).querySelector('.yai-dismiss').disabled).toBe(false);
    expect(text(t.row('snippet', 7).querySelector('.yai-rowmsg'))).toBe('');
    expectQuiet(t);
  });

  test('Discard: the item\'s own route, once, and the row says what happened', async () => {
    const t = boot();
    await openList(t, [SNIP, MAIL, TEXT]);
    const hold = defer();
    t.on('POST /api/code-box/snippets/7/withdraw', () => hold.p);
    t.on('POST /api/mcp-drafts/9/discard', () => ok({ id: 9, state: 'discarded', send_starts: 0 }));
    t.on('POST /api/mcp-drafts/10/discard', () => ok({ id: 10, state: 'discarded', send_starts: 2 }));
    const btn = t.row('snippet', 7).querySelector('.yai-dismiss');
    t.press(btn);
    await t.flush();
    expect([btn.disabled, t.row('snippet', 7).querySelector('.yai-flagbtn').disabled, text(t.row('snippet', 7).querySelector('.yai-rowmsg'))]).toEqual([true, true, 'Working…']);
    t.press(btn); t.press(t.row('snippet', 7).querySelector('.yai-flagbtn'));   // pressed again while it is on its way: nothing
    await t.flush();
    expect(t.q('.yai-flag').hidden).toBe(true);
    hold.res(ok({ id: 7, withdrawn_at: '2026-12-30T17:00:00.000Z', send_starts: 2 }));   // a count that is a draft's: a snippet's row does not read it
    await t.flush();
    expect(t.of('POST /api/code-box/snippets/7/withdraw')).toEqual([['POST /api/code-box/snippets/7/withdraw', {}]]);
    expect(acts(t.row('snippet', 7))).toEqual([]);
    expect(text(t.row('snippet', 7).querySelector('.yai-rowmsg'))).toBe('Dismissed. It is no longer waiting for you.');
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    t.press(t.row('draft', 10).querySelector('.yai-dismiss'));
    await t.flush();
    expect(text(t.row('draft', 9).querySelector('.yai-rowmsg'))).toBe('Dismissed. It is no longer waiting for you.');
    expect(text(t.row('draft', 10).querySelector('.yai-rowmsg'))).toBe('Dismissed. A send was started from this draft before, so it may or may not have gone out. Look in the mailbox or the conversation.');
    expect(t.of('POST /api/mcp-drafts/9/discard').length).toBe(1);
    expect(t.swals.length).toBe(3);
    expectQuiet(t);
  });

  test.each([
    ['404', () => apiError(404), 'This item is no longer waiting for you: it was sent, discarded or flagged already. Press Refresh to read the list again.', []],
    ['409 draft_sent', () => apiError(409, { code: 'draft_sent' }), 'This draft was already sent, so it was not dismissed.', []],
    ['409, another code', () => apiError(409, { code: 'other' }), 'The item could not be dismissed. Try again.', ['Open', 'Dismiss', 'Flag']],
    ['429', () => apiError(429, { code: 'slow_down' }), 'Too many requests. Nothing was changed. Wait a minute and try again.', ['Open', 'Dismiss', 'Flag']],
    ['500', () => apiError(500), 'The item could not be dismissed. Try again.', ['Open', 'Dismiss', 'Flag']],
    ['an answer that is not success', () => null, 'The item could not be dismissed. Try again.', ['Open', 'Dismiss', 'Flag']],
  ])('refused (%s): a plain sentence on the row', async (_, answer, sentence, left) => {
    const t = boot();
    await openList(t, [MAIL]);
    t.on('POST /api/mcp-drafts/9/discard', () => { const a = answer(); if (a instanceof Error) throw a; return a; });
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    expect(text(t.row('draft', 9).querySelector('.yai-rowmsg'))).toBe(sentence);
    expect(acts(t.row('draft', 9))).toEqual(left);
    for (const b of t.row('draft', 9).querySelectorAll('button')) expect(b.disabled).toBe(false);
    expectQuiet(t);
  });

  test('with no SweetAlert on the page the browser\'s own question is asked', async () => {
    const t = boot({ swal: false });
    await openList(t, [SNIP]);
    t.state.confirm = false;
    t.press(t.row('snippet', 7).querySelector('.yai-dismiss'));
    await t.flush();
    expect(t.confirms).toEqual(['Discard this snippet? Close the two stale tasks — It will no longer be offered to run. This cannot be undone.']);
    expect(t.calls.filter((c) => /withdraw/.test(c[0]))).toEqual([]);
    expectQuiet(t);
  });

  test('the question names the item as text: markup in a title is words, and an item with no title is "(no title)"', async () => {
    const t = boot();
    await openList(t, [{ ...SNIP, title: '<b>Close</b> all' }, { ...MAIL, title: '   ' }]);
    t.state.confirm = false;
    t.press(t.row('snippet', 7).querySelector('.yai-dismiss'));
    await t.flush();
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    expect(t.swals.map((s) => [s.text.split(' — ')[0], s.html, s.title])).toEqual([['<b>Close</b> all', undefined, undefined], ['(no title)', undefined, undefined]]);
    expectQuiet(t);
  });

  test('Refresh is off while a dismiss is on its way and back on when it settles', async () => {
    const t = boot();
    await openList(t, [SNIP, MAIL]);
    const hold = defer();
    t.on('POST /api/code-box/snippets/7/withdraw', () => hold.p);
    expect(t.q('.yai-refresh').disabled).toBe(false);
    t.press(t.row('snippet', 7).querySelector('.yai-dismiss'));
    await t.flush();
    expect(t.q('.yai-refresh').disabled).toBe(true);
    t.press(t.q('.yai-refresh'));
    await t.flush();
    expect(t.of(LIST).length).toBe(1);
    // a second row on its way: Refresh waits for both
    const hold2 = defer();
    t.on('POST /api/mcp-drafts/9/discard', () => hold2.p);
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    hold.rej(apiError(500));
    await t.flush();
    expect(t.q('.yai-refresh').disabled).toBe(true);
    hold2.rej(apiError(500));
    await t.flush();
    expect(t.q('.yai-refresh').disabled).toBe(false);
    expectQuiet(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('Flag', () => {
  const flagOpen = async (t, kind, id) => { t.press(t.row(kind, id).querySelector('.yai-flagbtn')); await t.flush(); };
  const choose = (t, value) => {
    const r = t.q(`.yai-reason input[value="${value}"]`);
    t.press(r);                                    // a real click on the radio: it checks itself and fires change
    return r;
  };

  test('the dialog: the item, three reasons, what flagging does — and nothing is sent until a reason is chosen and Flag is pressed', async () => {
    const t = boot();
    await openList(t, [SNIP, NAMED]);
    expect(t.q('.yai-flag').hidden).toBe(true);
    await flagOpen(t, 'snippet', 7);
    expect(t.q('.yai-flag').hidden).toBe(false);
    expect(t.d.activeElement).toBe(t.q('.yai-flag-box'));
    expect(text(t.q('.yai-flag-box h3'))).toBe('Flag this item');
    expect(text(t.q('.yai-flag-what'))).toBe('Close the two stale tasks');
    expect(text(t.q('.yai-flag-why'))).toBe('Why are you flagging it?');
    expect(t.q('.yai-flag-why').classList.contains('yc-flabel')).toBe(true);
    expect(t.q('.yai-flag-says').classList.contains('yc-hint')).toBe(true);
    expect([...t.root().querySelectorAll('.yai-reason')].map((l) => [l.querySelector('input').type, l.querySelector('input').name, l.querySelector('input').value, l.textContent, l.querySelector('input').checked])).toEqual([
      ['radio', 'yaiReason', 'not_asked', 'I did not ask for this', false],
      ['radio', 'yaiReason', 'wrong', 'It is wrong or misleading', false],
      ['radio', 'yaiReason', 'other', 'Other', false]]);
    expect(text(t.q('.yai-flag-says'))).toBe('Flagging tells IT about this item and removes it from your list: it can no longer be used from its link.');
    expect(t.q('.yai-flag-go').disabled).toBe(true);
    t.press(t.q('.yai-flag-go'));                  // disabled: a press does nothing
    await t.flush();
    expect(t.of(FLAG)).toEqual([]);
    // Tab stays in the dialog
    const seen = new Set();
    for (let i = 0; i < 8; i++) { t.key(t.d.activeElement, 'Tab'); seen.add(t.d.activeElement); }
    for (const n of seen) expect(t.q('.yai-flag-box').contains(n)).toBe(true);
    expect(seen.size).toBe(4);                     // three radios and Cancel: Flag is disabled
    choose(t, 'wrong');
    expect(t.q('.yai-flag-go').disabled).toBe(false);
    // Cancel: nothing sent, nothing left ticked for the next item
    t.press(t.q('.yai-flag-cancel'));
    expect(t.q('.yai-flag').hidden).toBe(true);
    await flagOpen(t, 'snippet', 11);
    expect([...t.root().querySelectorAll('.yai-reason input')].map((r) => r.checked)).toEqual([false, false, false]);
    expect(t.q('.yai-flag-go').disabled).toBe(true);
    expect(text(t.q('.yai-flag-what'))).toBe('Named to me');
    expect(text(t.q('.yai-flag-says'))).toBe('Flagging tells IT about this item. You cannot remove this one: it stays open to its owner.');
    // Esc closes the dialog, not the list
    t.key(t.q('.yai-flag-box'), 'Escape');
    expect([t.q('.yai-flag').hidden, t.w.ycAiInbox.isOpen()]).toEqual([true, true]);
    await t.flush();
    expect(t.of(FLAG)).toEqual([]);
    expectQuiet(t);
  });

  test.each([['not_asked'], ['wrong'], ['other']])('reason %s: one POST with the kind, the id as a number and that reason', async (reason) => {
    const t = boot();
    await openList(t, [MAIL]);
    const hold = defer();
    t.on(FLAG, () => hold.p);
    await flagOpen(t, 'draft', 9);
    choose(t, reason);
    t.press(t.q('.yai-flag-go'));
    await t.flush();
    expect(t.q('.yai-flag').hidden).toBe(true);
    const r = t.row('draft', 9);
    expect([text(r.querySelector('.yai-rowmsg')), r.querySelector('.yai-flagbtn').disabled, r.querySelector('.yai-dismiss').disabled]).toEqual(['Working…', true, true]);
    t.press(r.querySelector('.yai-flagbtn'));      // again while it is on its way: nothing
    await t.flush();
    expect(t.q('.yai-flag').hidden).toBe(true);
    hold.res(ok({ kind: 'draft', id: 9, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null }));
    await t.flush();
    expect(t.of(FLAG)).toEqual([[FLAG, { kind: 'draft', id: 9, reason }]]);
    expect(typeof t.of(FLAG)[0][1].id).toBe('number');
    expect(text(r.querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It was removed: it can no longer be sent from its link.');
    expect(acts(r)).toEqual([]);
    expectQuiet(t);
  });

  const flagWith = async (item, answer) => {
    const t = boot();
    await openList(t, [item]);
    t.on(FLAG, () => { const a = typeof answer === 'function' ? answer() : answer; if (a instanceof Error) throw a; return a; });
    await flagOpen(t, item.kind, item.id);
    choose(t, 'not_asked');
    t.press(t.q('.yai-flag-go'));
    await t.flush();
    return t;
  };

  test('Refresh is off while a flag is on its way; when `alerted: false` arrives it is back on and the row keeps its sentence and Flag again', async () => {
    const t = boot();
    await openList(t, [SNIP, MAIL]);
    const f = defer();
    t.on(FLAG, () => f.p);
    await flagOpen(t, 'snippet', 7);
    choose(t, 'wrong');
    expect(t.q('.yai-refresh').disabled).toBe(false);
    t.press(t.q('.yai-flag-go'));
    await t.flush();
    expect(t.q('.yai-refresh').disabled).toBe(true);
    t.press(t.q('.yai-refresh'));
    await t.flush();
    expect(t.of(LIST).length).toBe(1);             // a disabled Refresh reads nothing
    f.res(ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: false }));
    await t.flush();
    expect(t.q('.yai-refresh').disabled).toBe(false);
    expect(text(t.row('snippet', 7).querySelector('.yai-rowmsg'))).toBe('Flagged, but IT could not be told just now. Press Flag again to try once more. It was removed: it can no longer be run.');
    expect(acts(t.row('snippet', 7))).toEqual(['Flag again']);
    expectQuiet(t);
  });

  test('the flag dialog dims the list behind it (source: jsdom lays nothing out)', () => {
    const rule = SRC.split('\n').filter((l) => /#ycAiInbox \.yai-flag \{/.test(l) || /^\s*'  background: var\(--backdrop\); \}',/.test(l));
    expect(rule.length).toBe(2);
    expect(SRC).toMatch(/'#ycAiInbox \.yai-flag \{ position: absolute; inset: 0;[^}]*',\n\s*'  background: var\(--backdrop\); \}',/);
  });

  test('an answer that does not say `alerted` is "IT could not be told": Flag again stays', async () => {
    const t = await flagWith(SNIP, ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true }));
    expect(text(t.row('snippet', 7).querySelector('.yai-rowmsg'))).toBe('Flagged, but IT could not be told just now. Press Flag again to try once more. It was removed: it can no longer be run.');
    expect(acts(t.row('snippet', 7))).toEqual(['Flag again']);
    expectQuiet(t);
  });

  test('dismissed false on an item the person may discard: it is still open, and Dismiss stays with Open', async () => {
    const t = await flagWith(MAIL, ok({ kind: 'draft', id: 9, flagged: true, dismissed: false, alerted: true, send_starts: 0, send_started_at: null }));
    expect(text(t.row('draft', 9).querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It is still open to its owner.');
    expect(acts(t.row('draft', 9))).toEqual(['Open', 'Dismiss']);
    expectQuiet(t);
  });

  test('flagged and IT was told: a snippet that was removed', async () => {
    const t = await flagWith(SNIP, ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: true }));
    expect(text(t.row('snippet', 7).querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It was removed: it can no longer be run.');
    expect(acts(t.row('snippet', 7))).toEqual([]);
    expectQuiet(t);
  });

  test('`repeated` on a first press (a double press) is the same success', async () => {
    const t = await flagWith(SNIP, ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: true, repeated: true }));
    expect(text(t.row('snippet', 7).querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It was removed: it can no longer be run.');
    expect(acts(t.row('snippet', 7))).toEqual([]);
    expectQuiet(t);
  });

  test('dismissed false: it is still open to its owner, and Open stays', async () => {
    const t = await flagWith(NAMED, ok({ kind: 'snippet', id: 11, flagged: true, dismissed: false, alerted: true }));
    expect(text(t.row('snippet', 11).querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It is still open to its owner.');
    expect(acts(t.row('snippet', 11))).toEqual(['Open']);
    expectQuiet(t);
  });

  test('no `dismissed` in the answer: nothing is said of the item, and it is no longer offered', async () => {
    const t = await flagWith(NAMED, ok({ kind: 'snippet', id: 11, flagged: true, alerted: true, repeated: true }));
    expect(text(t.row('snippet', 11).querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told.');
    expect(acts(t.row('snippet', 11))).toEqual([]);
    expectQuiet(t);
  });

  test('a draft from which a send was started: the row says it may have gone out', async () => {
    const t = await flagWith(MAIL, ok({ kind: 'draft', id: 9, flagged: true, dismissed: true, alerted: true, send_starts: 1, send_started_at: '2026-12-30T16:30:00.000Z' }));
    expect(text(t.row('draft', 9).querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It was removed: it can no longer be sent from its link. '
      + 'A send was started from this draft before you flagged it, so it may or may not have gone out. Look in the mailbox or the conversation.');
    expectQuiet(t);
  });

  test('alerted false: said plainly, Flag stays on the row, and pressing it sends the same flag again with no dialog', async () => {
    const answers = [
      ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: false }),
      ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: false, repeated: true }),
      ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: true, repeated: true }),
    ];
    const t = await flagWith(SNIP, () => answers.shift());
    const r = t.row('snippet', 7);
    const told = 'Flagged, but IT could not be told just now. Press Flag again to try once more. It was removed: it can no longer be run.';
    expect(text(r.querySelector('.yai-rowmsg'))).toBe(told);
    expect(acts(r)).toEqual(['Flag again']);
    expect(r.querySelector('.yai-flagbtn').disabled).toBe(false);
    t.press(r.querySelector('.yai-flagbtn'));
    await t.flush();
    expect(t.q('.yai-flag').hidden).toBe(true);    // no dialog: the reason is the one already given
    expect(text(r.querySelector('.yai-rowmsg'))).toBe(told);
    expect(acts(r)).toEqual(['Flag again']);
    t.press(r.querySelector('.yai-flagbtn'));
    await t.flush();
    expect(t.of(FLAG)).toEqual([1, 2, 3].map(() => [FLAG, { kind: 'snippet', id: 7, reason: 'not_asked' }]));
    expect(text(r.querySelector('.yai-rowmsg'))).toBe('Flagged. IT was told. It was removed: it can no longer be run.');
    expect(acts(r)).toEqual([]);
    expectQuiet(t);
  });

  test('alerted false on an item that stays open to its owner: Open and Flag again', async () => {
    const t = await flagWith(NAMED, ok({ kind: 'snippet', id: 11, flagged: true, dismissed: false, alerted: false }));
    expect(text(t.row('snippet', 11).querySelector('.yai-rowmsg'))).toBe('Flagged, but IT could not be told just now. Press Flag again to try once more. It is still open to its owner.');
    expect(acts(t.row('snippet', 11))).toEqual(['Open', 'Flag again']);
    expectQuiet(t);
  });

  test('a retry the server answers 404, 429 or 500: 404 ends it with a plain sentence; the others leave Flag again', async () => {
    const answers = [ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: false }), apiError(500), apiError(429, { code: 'slow_down' }), apiError(404)];
    const t = await flagWith(SNIP, () => answers.shift());
    const r = t.row('snippet', 7);
    t.press(r.querySelector('.yai-flagbtn'));
    await t.flush();
    expect([text(r.querySelector('.yai-rowmsg')), acts(r)]).toEqual(['The flag could not be recorded. Try again.', ['Flag again']]);
    t.press(r.querySelector('.yai-flagbtn'));
    await t.flush();
    expect([text(r.querySelector('.yai-rowmsg')), acts(r)]).toEqual(['Too many requests. Nothing was changed. Wait a minute and try again.', ['Flag again']]);
    t.press(r.querySelector('.yai-flagbtn'));
    await t.flush();
    expect([text(r.querySelector('.yai-rowmsg')), acts(r)]).toEqual(['The server has nothing left to retry for this flag. IT was most likely told by now. If it matters, tell IT yourself.', []]);
    expect(t.of(FLAG).length).toBe(4);
    expect(t.q('.yai-flag').hidden).toBe(true);
    expectQuiet(t);
  });

  test.each([
    ['503 ai_inbox_not_set_up', () => apiError(503, { code: 'ai_inbox_not_set_up', message: 'x' }), 'Flagging is not set up on this server yet. Nothing was flagged, removed or reported. Tell IT yourself.', ['Open', 'Dismiss', 'Flag']],
    ['429 flag_limit', () => apiError(429, { code: 'flag_limit' }), 'You have flagged too many items in the last hour. Nothing was flagged. Try again later, or tell IT yourself.', ['Open', 'Dismiss', 'Flag']],
    ['429 slow_down', () => apiError(429, { code: 'slow_down' }), 'Too many requests. Nothing was changed. Wait a minute and try again.', ['Open', 'Dismiss', 'Flag']],
    ['404', () => apiError(404, { status: 'error', message: 'Not found' }), 'This item is no longer waiting for you: it was sent, discarded or flagged already. Nothing was flagged now. Press Refresh to read the list again.', []],
    ['500', () => apiError(500), 'The flag could not be recorded. Try again.', ['Open', 'Dismiss', 'Flag']],
    ['an answer without flagged: true', () => ok({ kind: 'snippet', id: 7, alerted: true, dismissed: true }), 'The flag could not be recorded. Try again.', ['Open', 'Dismiss', 'Flag']],
    ['an answer for another item', () => ok({ kind: 'snippet', id: 8, flagged: true, alerted: true, dismissed: true }), 'The flag could not be recorded. Try again.', ['Open', 'Dismiss', 'Flag']],
    ['an answer for another kind', () => ok({ kind: 'draft', id: 7, flagged: true, alerted: true, dismissed: true }), 'The flag could not be recorded. Try again.', ['Open', 'Dismiss', 'Flag']],
  ])('refused (%s): one plain sentence, and what the row still offers', async (_, answer, sentence, left) => {
    const t = await flagWith(SNIP, answer);
    const r = t.row('snippet', 7);
    expect(text(r.querySelector('.yai-rowmsg'))).toBe(sentence);
    expect(acts(r)).toEqual(left);
    for (const b of r.querySelectorAll('button')) expect(b.disabled).toBe(false);
    // a first flag that failed asks for the reason again: nothing is remembered
    if (left.includes('Flag')) {
      t.press(r.querySelector('.yai-flagbtn'));
      await t.flush();
      expect(t.q('.yai-flag').hidden).toBe(false);
      expect(t.q('.yai-flag-go').disabled).toBe(true);
    }
    expectQuiet(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the notice: told once per item', () => {
  const N1 = { kind: 'snippet', id: 7, title: '<img src=x onerror="window.__pwned=1">', app: 'Example Desk AI' };
  const N2 = { kind: 'draft', id: 9, title: 'Your appointment', app: 'Example Desk AI' };
  const N3 = { kind: 'draft', id: 10, title: 'Text message', app: null };
  const fresh = (items, more) => ok({ count: items.length, items, more: more === true });

  test('start asks once; items become ONE notice in the reload notice\'s style; the server is not told until the person acts on it', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1, N2]));
    expect(t.w.ycAiInbox.start()).toBe(true);
    expect(t.toast()).toBe(null);
    await t.flush();
    const card = t.toast();
    expect(card).not.toBe(null);
    expect(t.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(card.getAttribute('role')).toBe('status');
    expect(text(card.querySelector('.yai-toast-text'))).toBe('Your AI filed 2 items for you');
    expect([...card.querySelectorAll('button')].map((b) => [b.textContent, b.getAttribute('aria-label'), b.type])).toEqual([['Open', null, 'button'], ['', 'Dismiss', 'button']]);
    expect(card.textContent).not.toMatch(/img|Example|appointment/);   // no word of the filing AI's is in the notice
    expect(card.querySelectorAll('img').length).toBe(0);
    expect(t.w.__pwned).toBe(undefined);
    expect(card.parentNode.id).toBe('ycAiToastHost');                  // no version guard on this page: a corner of its own
    expect(t.calls).toEqual([[NEW]]);                                  // shown is not yet noticed
    expect(t.w.ycAiInbox.isOpen()).toBe(false);                        // a notice, not the list
    expectQuiet(t);
  });

  test('x on the notice: the card goes and the server is told, once, of exactly the items it named', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1, N2]));
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    t.w.ycAiInbox.start();
    await t.flush();
    t.on(NEW, () => fresh([N1, N2, N3]));          // a later one joins the same card
    t.intervals[0].fn();
    await t.flush();
    expect(t.of(NOTICED)).toEqual([]);
    const x = t.toast().querySelector('.yai-toast-x');
    t.press(x);
    t.press(x);                                    // a second press of a card that is gone
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED)).toEqual([[NOTICED, { items: [{ kind: 'snippet', id: 7 }, { kind: 'draft', id: 9 }, { kind: 'draft', id: 10 }] }]]);
    expect(t.w.ycAiInbox.isOpen()).toBe(false);
    expectQuiet(t);
  });

  test('a card nobody acted on is offered again after a reload: told once is never told never', async () => {
    const offer = () => fresh([N1, N2]);
    const a = boot();
    a.on(NEW, offer);
    a.w.ycAiInbox.start();
    await a.flush();
    expect(a.toast()).not.toBe(null);
    a.intervals[0].fn();                           // the same page: never a second card
    await a.flush();
    expect(a.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(a.of(NOTICED)).toEqual([]);             // the server was told nothing, so it still offers them
    const b = boot();                              // the reload: a new page, the module from the start
    b.on(NEW, offer);
    b.w.ycAiInbox.start();
    await b.flush();
    expect(text(b.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 2 items for you');
    expectQuiet(a); expectQuiet(b);
  });

  test('an answer that arrives while the tab is hidden shows nothing and keeps nothing: the next tick announces it', async () => {
    const t = boot();
    const slow = defer();
    t.on(NEW, () => slow.p);
    t.w.ycAiInbox.start();
    await t.flush();
    t.state.vis = 'hidden';
    slow.res(fresh([N1]));
    await t.flush();
    expect(t.toast()).toBe(null);
    t.state.vis = 'visible';
    t.on(NEW, () => fresh([N1]));
    t.intervals[0].fn();
    await t.flush();
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
    expect(t.of(NOTICED)).toEqual([]);
    expectQuiet(t);
  });

  test('a card pressed after the session became someone else\'s tells the server nothing', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1]));
    t.w.ycAiInbox.start();
    await t.flush();
    const x = t.toast().querySelector('.yai-toast-x');
    t.state.who = { sub: '9', viewAs: false };
    t.press(x);
    await t.flush();
    expect([t.toast(), t.calls.length]).toEqual([null, 1]);
    expectQuiet(t);
  });

  test.each([
    [[N1], false, 'Your AI filed 1 item for you'],
    [[N1, N2, N3], false, 'Your AI filed 3 items for you'],
    [[N1, N2], true, 'Your AI filed more than 2 items for you'],
  ])('the words count the items (%#)', async (items, more, words) => {
    const t = boot();
    t.on(NEW, () => fresh(items, more));
    t.on(NOTICED, () => ok({ noticed: 0 }));
    t.w.ycAiInbox.start();
    await t.flush();
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe(words);
    expectQuiet(t);
  });

  test('nothing new: no notice and no "noticed"; items this page cannot name are not announced', async () => {
    const t = boot();
    t.on(NEW, () => fresh([]));
    t.w.ycAiInbox.start();
    await t.flush();
    t.on(NEW, () => fresh([{ kind: 'snippet', id: '7' }, { kind: 'memo', id: 3 }, null]));
    t.intervals[0].fn();
    await t.flush();
    t.on(NEW, () => ({ status: 'error', items: [N1] }));
    t.intervals[0].fn();
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.calls).toEqual([[NEW], [NEW], [NEW]]);
    expectQuiet(t);
  });

  test('a poll that fails is silent', async () => {
    const t = boot();
    const errors = jest.spyOn(t.w.console, 'error').mockImplementation(() => {});
    t.on(NEW, () => { throw apiError(500); });
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.d.querySelector('.swal2-container')).toBe(null);
    expect(errors).not.toHaveBeenCalled();
    expect(t.pageErrors).toEqual([]);
    expect(unhandled).toEqual([]);
    // and the next poll is asked as usual
    t.on(NEW, () => fresh([N1]));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.intervals[0].fn();
    await t.flush();
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
  });

  test('never a second notice for the same item, even when "noticed" failed and the server offers it again; a new one gets a notice of its own', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1, N2]));
    t.on(NOTICED, () => { throw apiError(500); });
    t.w.ycAiInbox.start();
    await t.flush();
    const card = t.toast();
    t.intervals[0].fn();                           // the server was not told yet: it offers the same two
    await t.flush();
    expect(t.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(t.toast()).toBe(card);
    expect(text(card.querySelector('.yai-toast-text'))).toBe('Your AI filed 2 items for you');
    expect(t.of(NOTICED).length).toBe(0);
    // the person dismisses it: the same two are still never announced again
    t.press(card.querySelector('.yai-toast-x'));
    expect(t.toast()).toBe(null);
    t.intervals[0].fn();
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED).length).toBe(1);
    // a third item: one notice, for it alone
    t.on(NEW, () => fresh([N1, N3, N2, N3]));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.intervals[0].fn();
    await t.flush();
    expect(t.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
    t.press(t.toast().querySelector('.yai-toast-x'));
    await t.flush();
    expect(t.of(NOTICED)[1]).toEqual([NOTICED, { items: [{ kind: 'draft', id: 10 }] }]);
    expect(t.of(NOTICED).length).toBe(2);
    expectQuiet(t);
  });

  test('a later item while the notice is still up: the same one notice, counting both', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1]));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.w.ycAiInbox.start();
    await t.flush();
    const card = t.toast();
    t.on(NEW, () => fresh([N2]));
    t.intervals[0].fn();
    await t.flush();
    expect(t.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(t.toast()).toBe(card);
    expect(text(card.querySelector('.yai-toast-text'))).toBe('Your AI filed 2 items for you');
    expect(t.of(NOTICED)).toEqual([]);
    expectQuiet(t);
  });

  test('a notice that is not on the screen tells nobody: no "noticed", and the items are announced when it can be seen', async () => {
    let host;
    const t = boot({ vg: (d) => { host = d.createElement('div'); host.id = 'vgStack'; host.hidden = true; d.body.appendChild(host); return { stackHost: () => host }; } });
    t.on(NEW, () => fresh([N1]));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.of(NOTICED)).toEqual([]);
    expect(t.toast()).toBe(null);                  // and no card is left waiting where nobody sees it
    host.hidden = false;
    t.intervals[0].fn();
    await t.flush();
    expect(t.toast().parentNode).toBe(host);       // in the version guard's stack, with the reload notice
    expect(t.d.getElementById('ycAiToastHost')).toBe(null);
    expect(t.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');   // counted once, not once per try
    expect(t.of(NOTICED)).toEqual([]);
    expectQuiet(t);
  });

  test('Open on the notice: the server is told of exactly the card\'s items, the list opens, and the list names none of them a second time', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1, N2]));
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    // the list was read before the notice was recorded, and holds one more new item the card never named
    t.on(LIST, () => ok({ items: [{ ...SNIP, noticed: false }, { ...TEXT, noticed: false }], more: false }));
    t.w.ycAiInbox.start();
    await t.flush();
    t.press(t.toast().querySelector('.yai-toast-open'));
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.w.ycAiInbox.isOpen()).toBe(true);
    expect(t.rows().length).toBe(2);
    expect(t.viewCalls).toEqual([]);
    expect(t.of(NOTICED).map((c) => c[1])).toEqual([{ items: [{ kind: 'snippet', id: 7 }, { kind: 'draft', id: 9 }] }, { items: [{ kind: 'draft', id: 10 }] }]);
    expectQuiet(t);
  });

  test('the list opened from the launcher while the card is up: the card goes unpressed, and the rows the list draws are what the server is told', async () => {
    const t = boot();
    t.on(NEW, () => fresh([N1, N2]));
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    t.on(LIST, () => ok({ items: [{ ...SNIP, noticed: false }], more: false }));
    t.w.ycAiInbox.start();
    await t.flush();
    t.w.openAiInbox();
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED).map((c) => c[1])).toEqual([{ items: [{ kind: 'snippet', id: 7 }] }]);
    // and the one it did not draw is still not announced a second time on this page
    t.press(t.q('.yai-close'));
    t.intervals[0].fn();
    await t.flush();
    expect(t.toast()).toBe(null);
    expectQuiet(t);
  });

  test('an item first seen in the list is never announced afterwards, even when the server offers it again', async () => {
    const t = boot();
    t.on(NEW, () => fresh([]));
    t.on(NOTICED, () => { throw apiError(500); });   // the server did not record it
    t.w.ycAiInbox.start();
    await openList(t, [{ ...SNIP, noticed: false }]);
    t.press(t.q('.yai-close'));
    t.on(NEW, () => fresh([N1]));
    t.intervals[0].fn();
    await t.flush();
    expect(t.toast()).toBe(null);
    expectQuiet(t);
  });

  test('while the list is open a poll announces nothing: the list is where it is seen', async () => {
    const t = boot();
    t.on(NEW, () => fresh([]));
    t.w.ycAiInbox.start();
    await openList(t, []);
    t.on(NEW, () => fresh([N1]));
    t.intervals[0].fn();
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED)).toEqual([]);
    // closed again: the next poll tells
    t.press(t.q('.yai-close'));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.intervals[0].fn();
    await t.flush();
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
    expectQuiet(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the poll: when it asks and when it stops', () => {
  const none = () => ok({ count: 0, items: [], more: false });

  test('one poll of ten minutes; a tick asks only while the tab is visible', async () => {
    const t = boot();
    t.on(NEW, none);
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.intervals.map((i) => [i.ms, i.cleared])).toEqual([[600000, false]]);
    t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(2);
    t.state.vis = 'hidden';
    t.intervals[0].fn(); t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(2);
    t.state.vis = 'visible';
    t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(3);
    expectQuiet(t);
  });

  test('one ask at a time: a tick while an answer is on its way asks nothing', async () => {
    const t = boot();
    const slow = defer();
    t.on(NEW, () => slow.p);
    t.w.ycAiInbox.start();
    await t.flush();
    t.intervals[0].fn(); t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(1);
    slow.res(none());
    await t.flush();
    t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(2);
    expectQuiet(t);
  });

  test('stop() with the same person still signed in: an answer on its way is dropped, and so is one from before a new start()', async () => {
    const t = boot();
    const one = defer(), two = defer();
    const answers = [one, two];
    t.on(NEW, () => answers.shift().p);
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    t.w.ycAiInbox.start();
    await t.flush();
    t.w.ycAiInbox.stop();
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.of(NEW).length).toBe(2);
    one.res(ok({ count: 1, items: [{ kind: 'snippet', id: 7, title: 'x', app: null }], more: false }));
    await t.flush();
    expect([t.toast(), t.of(NOTICED).length]).toEqual([null, 0]);
    t.w.ycAiInbox.stop();
    two.res(ok({ count: 1, items: [{ kind: 'snippet', id: 8, title: 'y', app: null }], more: false }));
    await t.flush();
    expect([t.toast(), t.of(NOTICED).length]).toEqual([null, 0]);
    expectQuiet(t);
  });

  test('a tab that becomes visible asks at once only when ten minutes have passed since the last ask', async () => {
    const t = boot();
    t.on(NEW, none);
    t.w.ycAiInbox.start();
    await t.flush();
    const seen = () => t.d.dispatchEvent(new t.w.Event('visibilitychange'));
    t.state.now += POLL_MS - 1;
    seen(); await t.flush();
    expect(t.of(NEW).length).toBe(1);
    t.state.now += 1;
    t.state.vis = 'hidden';
    seen(); await t.flush();
    expect(t.of(NEW).length).toBe(1);              // it became hidden, not visible
    t.state.vis = 'visible';
    seen(); await t.flush();
    expect(t.of(NEW).length).toBe(2);
    seen(); await t.flush();
    expect(t.of(NEW).length).toBe(2);              // asked a moment ago
    expectQuiet(t);
  });

  test('a page that starts hidden asks nothing until it is seen', async () => {
    const t = boot();
    t.on(NEW, none);
    t.state.vis = 'hidden';
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.calls).toEqual([]);
    t.state.vis = 'visible';
    t.d.dispatchEvent(new t.w.Event('visibilitychange'));
    await t.flush();
    expect(t.calls).toEqual([[NEW]]);
    expectQuiet(t);
  });

  test.each([
    ['nobody is signed in', null],
    ['View-as', { sub: '6', viewAs: true }],
    ['a session with no sub', { sub: '', viewAs: false }],
    ['a shell that answers something else', { sub: 6 }],
  ])('start with %s: no poll, nothing asked', async (_, who) => {
    const t = boot({ who });
    expect(t.w.ycAiInbox.start()).toBe(false);
    await t.flush();
    expect(t.calls).toEqual([]);
    expect(t.active()).toEqual([]);
    t.d.dispatchEvent(new t.w.Event('visibilitychange'));
    await t.flush();
    expect(t.calls).toEqual([]);
    expectQuiet(t);
  });

  test('no shell function to ask who the session is: nothing is asked', async () => {
    const t = boot();
    t.w.ycSessionWho = undefined;
    expect(t.w.ycAiInbox.start()).toBe(false);
    t.w.ycSessionWho = () => { throw new Error('broken'); };
    expect(t.w.ycAiInbox.start()).toBe(false);
    expect(t.w.ycAiInbox.open()).toBe(false);
    await t.flush();
    expect(t.calls).toEqual([]);
    expectQuiet(t);
  });

  test('a session that ran out: ticks ask nothing (apiSend would open the sign-in box); the same person back, they ask again', async () => {
    const t = boot();
    t.on(NEW, none);
    t.w.ycAiInbox.start();
    await t.flush();
    t.state.who = null;
    t.intervals[0].fn(); await t.flush();
    t.state.now += POLL_MS;
    t.d.dispatchEvent(new t.w.Event('visibilitychange')); await t.flush();
    expect(t.of(NEW).length).toBe(1);
    t.state.who = { sub: '6', viewAs: false };
    t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(2);
    expectQuiet(t);
  });

  test('stop: the poll is cleared, the notice and the list go, and a late tick asks nothing', async () => {
    const t = boot();
    t.on(NEW, () => ok({ count: 1, items: [{ kind: 'snippet', id: 7, title: 'x', app: 'y' }], more: false }));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.toast()).not.toBe(null);
    t.w.ycAiInbox.stop();
    expect(t.toast()).toBe(null);
    expect(t.active()).toEqual([]);
    const before = t.calls.length;
    t.intervals[0].fn();                           // a timer that fires anyway
    t.state.now += POLL_MS;
    t.d.dispatchEvent(new t.w.Event('visibilitychange'));
    await t.flush();
    expect(t.calls.length).toBe(before);
    // with the list open
    await openList(t, [SNIP]);
    t.w.ycAiInbox.stop();
    expect([t.w.ycAiInbox.isOpen(), t.root().hidden, t.rows().length, text(t.q('.yai-msg'))]).toEqual([false, true, 0, '']);
    t.w.ycAiInbox.stop();                          // twice: nothing thrown
    expectQuiet(t);
  });

  test('start twice for the same person: one poll, and what was announced stays announced', async () => {
    const t = boot();
    t.on(NEW, () => ok({ count: 1, items: [{ kind: 'snippet', id: 7, title: 'x', app: 'y' }], more: false }));
    t.on(NOTICED, () => ok({ noticed: 1 }));
    t.w.ycAiInbox.start();
    await t.flush();
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.intervals.map((i) => i.cleared)).toEqual([true, false]);
    expect(t.d.querySelectorAll('#ycAiToast').length).toBe(1);
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
    expect(t.of(NOTICED).length).toBe(0);
    expectQuiet(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('one person: an answer asked for under one session is never shown under another', () => {
  const one = (id) => ok({ count: 1, items: [{ kind: 'snippet', id, title: 'x', app: 'y' }], more: false });

  test('a poll parked across sign-out and another person\'s sign-in is dropped; the next person gets only their own', async () => {
    const t = boot();
    const parked = defer();
    t.on(NEW, () => parked.p);
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    t.w.ycAiInbox.start();
    await t.flush();
    t.w.ycAiInbox.stop();                          // the shell's logout
    t.state.who = { sub: '9', viewAs: false };
    const theirs = defer();
    t.on(NEW, () => theirs.p);
    t.w.ycAiInbox.start();                         // the next person's sign-in
    await t.flush();
    parked.res(one(7));                            // the first person's answer arrives now
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED)).toEqual([]);
    theirs.res(one(55));
    await t.flush();
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
    t.press(t.toast().querySelector('.yai-toast-x'));
    await t.flush();
    expect(t.of(NOTICED)).toEqual([[NOTICED, { items: [{ kind: 'snippet', id: 55 }] }]]);
    expectQuiet(t);
  });

  test('with no stop at all: the session became someone else\'s while the poll was on its way', async () => {
    const t = boot();
    const parked = defer();
    t.on(NEW, () => parked.p);
    t.w.ycAiInbox.start();
    await t.flush();
    t.state.who = { sub: '9', viewAs: false };
    parked.res(one(7));
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED)).toEqual([]);
    // the old poll's ticks ask nothing for the new person either
    t.intervals[0].fn(); await t.flush();
    expect(t.of(NEW).length).toBe(1);
    expectQuiet(t);
  });

  test.each([
    ['became View-as', { sub: '6', viewAs: true }],
    ['ended', null],
  ])('the session %s while the poll was on its way: dropped', async (_, who) => {
    const t = boot();
    const parked = defer();
    t.on(NEW, () => parked.p);
    t.w.ycAiInbox.start();
    await t.flush();
    t.state.who = who;
    parked.res(one(7));
    await t.flush();
    expect(t.toast()).toBe(null);
    expect(t.of(NOTICED)).toEqual([]);
    expectQuiet(t);
  });

  test('a start under another person drops what the last one was told and their notice', async () => {
    const t = boot();
    t.on(NEW, () => one(7));
    t.on(NOTICED, (b) => ok({ noticed: b.items.length }));
    t.w.ycAiInbox.start();
    await t.flush();
    expect(t.toast()).not.toBe(null);
    t.on(LIST, () => ok({ items: [{ ...SNIP, noticed: false }], more: false }));
    t.w.ycAiInbox.open();                          // the first person sees it in the list: the server is told, for them
    await t.flush();
    expect(t.of(NOTICED)).toEqual([[NOTICED, { items: [{ kind: 'snippet', id: 7 }] }]]);
    t.calls.length = 0;
    t.state.who = { sub: '9', viewAs: false };
    const theirs = defer();
    t.on(NEW, () => theirs.p);
    t.w.ycAiInbox.start();                         // no stop() in between
    expect([t.toast(), t.w.ycAiInbox.isOpen()]).toEqual([null, false]);
    theirs.res(one(7));                            // the same id, as the next person's own item: announced to them
    await t.flush();
    expect(text(t.toast().querySelector('.yai-toast-text'))).toBe('Your AI filed 1 item for you');
    t.press(t.toast().querySelector('.yai-toast-x'));
    await t.flush();
    expect(t.of(NOTICED)).toEqual([[NOTICED, { items: [{ kind: 'snippet', id: 7 }] }]]);   // the next person's own, under their session
    // and their list tells for them too: nothing the first person's page sent is remembered
    t.calls.length = 0;
    t.state.who = { sub: '11', viewAs: false };
    t.on(NEW, () => ok({ count: 0, items: [], more: false }));
    t.w.ycAiInbox.start();
    t.w.ycAiInbox.open();
    await t.flush();
    expect(t.of(NOTICED)).toEqual([[NOTICED, { items: [{ kind: 'snippet', id: 7 }] }]]);
    expectQuiet(t);
  });

  test('the list: an answer that arrives for someone else draws nothing and the list closes', async () => {
    const t = boot();
    const parked = defer();
    t.on(LIST, () => parked.p);
    t.w.ycAiInbox.open();
    await t.flush();
    t.state.who = { sub: '9', viewAs: false };
    parked.res(ok({ items: [SNIP], more: false }));
    await t.flush();
    expect([t.w.ycAiInbox.isOpen(), t.rows().length, t.of(NOTICED).length]).toEqual([false, 0, 0]);
    // and a refusal that arrives for someone else says nothing
    t.state.who = { sub: '6', viewAs: false };
    const parked2 = defer();
    t.on(LIST, () => parked2.p);
    t.w.ycAiInbox.open();
    await t.flush();
    t.state.who = null;
    parked2.rej(apiError(500));
    await t.flush();
    expect(t.w.ycAiInbox.isOpen()).toBe(false);
    expectQuiet(t);
  });

  test('a flag and a dismiss whose answers arrive after stop(): nothing is drawn, nothing thrown', async () => {
    const t = boot();
    await openList(t, [SNIP, MAIL]);
    const f = defer(), dm = defer();
    t.on(FLAG, () => f.p);
    t.on('POST /api/mcp-drafts/9/discard', () => dm.p);
    t.press(t.row('snippet', 7).querySelector('.yai-flagbtn'));
    t.press(t.q('.yai-reason input[value="other"]'));
    t.press(t.q('.yai-flag-go'));
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    const flaggedRow = t.row('snippet', 7), dismissedRow = t.row('draft', 9);   // kept: stop() takes them out of the page
    expect([text(flaggedRow.querySelector('.yai-rowmsg')), text(dismissedRow.querySelector('.yai-rowmsg'))]).toEqual(['Working…', 'Working…']);
    t.w.ycAiInbox.stop();
    f.res(ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: true }));
    dm.rej(apiError(500));
    await t.flush();
    expect([text(flaggedRow.querySelector('.yai-rowmsg')), text(dismissedRow.querySelector('.yai-rowmsg'))]).toEqual(['Working…', 'Working…']);
    expect([flaggedRow.querySelector('.yai-open') !== null, dismissedRow.querySelector('.yai-dismiss').disabled]).toEqual([true, true]);
    expect([t.w.ycAiInbox.isOpen(), t.rows().length]).toEqual([false, 0]);
    expect(t.root().textContent).not.toMatch(/Flagged|dismissed/i);
    expectQuiet(t);
  });

  test('a dismiss that succeeded after stop(): the row it was pressed on is not touched', async () => {
    const t = boot();
    await openList(t, [MAIL]);
    const dm = defer();
    t.on('POST /api/mcp-drafts/9/discard', () => dm.p);
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    const r = t.row('draft', 9);
    t.w.ycAiInbox.stop();
    dm.res(ok({ id: 9, state: 'discarded', send_starts: 0 }));
    await t.flush();
    expect([text(r.querySelector('.yai-rowmsg')), r.querySelector('.yai-open') !== null]).toEqual(['Working…', true]);
    expectQuiet(t);
  });

  test('a flag that failed after stop(): the row it was pressed on is not touched', async () => {
    const t = boot();
    await openList(t, [SNIP]);
    const f = defer();
    t.on(FLAG, () => f.p);
    t.press(t.row('snippet', 7).querySelector('.yai-flagbtn'));
    t.press(t.q('.yai-reason input[value="wrong"]'));
    t.press(t.q('.yai-flag-go'));
    await t.flush();
    const r = t.row('snippet', 7);
    t.w.ycAiInbox.stop();
    f.rej(apiError(404));
    await t.flush();
    expect([text(r.querySelector('.yai-rowmsg')), r.querySelector('.yai-open') !== null, r.querySelector('.yai-flagbtn').disabled]).toEqual(['Working…', true, true]);
    expectQuiet(t);
  });

  describe.each([
    ['another person', { sub: '9', viewAs: false }],
    ['View-as', { sub: '6', viewAs: true }],
    ['signed out', null],
  ])('the session became %s while the list was open: a press sends nothing and the list closes', (_name, now) => {
    const setup = async () => {
      const t = boot();
      await openList(t, [SNIP, MAIL]);
      return t;
    };
    const after = async (t, n) => {
      await t.flush();
      expect(t.calls.length).toBe(n);
      expect([t.w.ycAiInbox.isOpen(), t.root().hidden, t.rows().length]).toEqual([false, true, 0]);
      expect(t.swals).toEqual([]);
      expectQuiet(t);
    };
    test('Flag → a reason → Flag', async () => {
      const t = await setup();
      t.press(t.row('snippet', 7).querySelector('.yai-flagbtn'));
      t.press(t.q('.yai-reason input[value="wrong"]'));
      const n = t.calls.length;
      t.state.who = now;
      t.press(t.q('.yai-flag-go'));
      await after(t, n);
    });
    test('Flag on the row (the dialog does not open)', async () => {
      const t = await setup();
      const n = t.calls.length;
      t.state.who = now;
      t.press(t.row('snippet', 7).querySelector('.yai-flagbtn'));
      await after(t, n);
    });
    test('Flag again', async () => {
      const t = await setup();
      t.on(FLAG, () => ok({ kind: 'snippet', id: 7, flagged: true, dismissed: true, alerted: false }));
      t.press(t.row('snippet', 7).querySelector('.yai-flagbtn'));
      t.press(t.q('.yai-reason input[value="wrong"]'));
      t.press(t.q('.yai-flag-go'));
      await t.flush();
      const again = t.row('snippet', 7).querySelector('.yai-flagbtn');
      expect(text(again)).toBe('Flag again');
      const n = t.calls.length;
      t.state.who = now;
      t.press(again);
      await after(t, n);
    });
    test('Dismiss (no question is asked)', async () => {
      const t = await setup();
      const n = t.calls.length;
      t.state.who = now;
      t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
      await after(t, n);
    });
    test('Dismiss, the session changing while the question is up', async () => {
      const t = await setup();
      const asked = defer();
      t.w.Swal.fire = () => asked.p;
      t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
      await t.flush();
      const n = t.calls.length;
      t.state.who = now;
      asked.res({ isConfirmed: true });
      await after(t, n);
    });
    test('Refresh', async () => {
      const t = await setup();
      const n = t.calls.length;
      t.state.who = now;
      t.press(t.q('.yai-refresh'));
      await after(t, n);
    });
  });

  test('a View-as list has no session of its own: Refresh asks nothing and the sentence stays', async () => {
    const t = boot({ who: { sub: '6', viewAs: true } });
    expect(t.w.ycAiInbox.open()).toBe(true);
    await t.flush();
    t.press(t.q('.yai-refresh'));
    await t.flush();
    expect([t.calls.length, t.w.ycAiInbox.isOpen(), text(t.q('.yai-msg'))]).toEqual([0, true, 'This list is your own, on your own sign-in. It is not available in this session.']);
    expectQuiet(t);
  });

  test('a Dismiss question answered after the list was opened afresh: nothing is sent for the old row', async () => {
    const t = boot();
    await openList(t, [MAIL]);
    const asked = defer();
    t.w.Swal.fire = () => asked.p;
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    t.w.ycAiInbox.open();
    await t.flush();
    const n = t.calls.length;
    asked.res({ isConfirmed: true });
    await t.flush();
    expect(t.calls.length).toBe(n);
    expect(text(t.row('draft', 9).querySelector('.yai-rowmsg'))).toBe('');
    expectQuiet(t);
  });

  test('a Dismiss question answered after stop(): nothing is sent', async () => {
    const t = boot();
    await openList(t, [MAIL]);
    const asked = defer();
    t.w.Swal.fire = () => asked.p;
    t.press(t.row('draft', 9).querySelector('.yai-dismiss'));
    await t.flush();
    const before = t.calls.length;
    t.w.ycAiInbox.stop();
    asked.res({ isConfirmed: true });
    await t.flush();
    expect(t.calls.length).toBe(before);
    expectQuiet(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the version guard\'s stack (public/js/versionGuard.js stackHost)', () => {
  test('one stack, in the page, the same element every time: the notice sits with the reload notice', async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://app.example.test/', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    pages.push(w);
    w.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
    w.eval(VG_SRC);
    expect(typeof w.VersionGuard.stackHost).toBe('function');
    const host = w.VersionGuard.stackHost();
    expect([host.id, host.isConnected, host.style.position, host.style.zIndex]).toEqual(['vgStack', true, 'fixed', '999']);
    expect(w.VersionGuard.stackHost()).toBe(host);
    expect(w.document.querySelectorAll('#vgStack').length).toBe(1);
    expect(w.fetch).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the shell (public/index.html)', () => {
  const cut = (from, to) => {
    const a = INDEX.indexOf(from);
    const b = INDEX.indexOf(to, a);
    if (a < 0 || b <= a) throw new Error('anchor not found: ' + from.slice(0, 50) + ' … ' + to.slice(0, 50));
    return INDEX.slice(a, b);
  };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const tok = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
  const LIVE = 4102444800, PAST = 1000000000;

  test('the module is loaded after the two views, once', () => {
    const at = (s) => INDEX.indexOf(s);
    expect(INDEX.split('<script src="/js/ycAiInbox.js"></script>').length).toBe(2);
    expect(at('<script src="/js/ycAiInbox.js"></script>')).toBeGreaterThan(at('<script src="/js/ycDraftView.js"></script>'));
    expect(at('<script src="/js/ycAiInbox.js"></script>')).toBeGreaterThan(at('<script src="/js/ycHiddenText.js"></script>'));
  });

  test('the launcher item: open to all staff, in no default layout, and its page call takes no argument', () => {
    const ctx = { window: {} };
    new Function('window', REGISTRY)(ctx.window);
    const it = ctx.window.FEATURE_REGISTRY.aiInbox;
    expect(it).toEqual({ label: 'From your AI', title: 'What your AI apps filed for you', icon: 'inbox', onclick: 'openAiInbox()' });
    expect(JSON.stringify(ctx.window.DEFAULT_LAYOUTS)).not.toMatch(/aiInbox/);
    expect(INDEX).toMatch(/^ {8}aiInbox: function \(\) \{ return pageCall\('openAiInbox', \[\]\); \},$/m);
  });

  describe('ycSessionWho', () => {
    const SRC_WHO = cut('    window.ycSessionWho = function ycSessionWho() {', '\n\n\n    function getJwtPayload(token) {');
    const READERS = cut('    function getJwtPayload(token) {', '    function activeViewAs() {');
    const whoWith = (jwt, state) => {
      const window = { AUTH_STATE: state === undefined ? { jwt } : state };
      new Function('window', 'atob', READERS + SRC_WHO)(window, (s) => Buffer.from(s, 'base64').toString('binary'));
      return window.ycSessionWho();
    };
    test.each([
      ['a live token', tok({ sub: 6, username: 'someone', exp: LIVE }), { sub: '6', viewAs: false }],
      ['a sub that is text', tok({ sub: '6', exp: LIVE }), { sub: '6', viewAs: false }],
      ['a View-as token', tok({ sub: 6, exp: LIVE, view_as: true, act: { sub: 1 } }), { sub: '6', viewAs: true }],
      ['view_as that is not true', tok({ sub: 6, exp: LIVE, view_as: 'true' }), { sub: '6', viewAs: false }],
      ['a token that ran out', tok({ sub: 6, exp: PAST }), null],
      ['a token with no exp', tok({ sub: 6 }), null],
      ['a token with no sub', tok({ username: 'someone', exp: LIVE }), null],
      ['an empty sub', tok({ sub: '', exp: LIVE }), null],
      ['no token', null, null],
      ['not a token', 'garbage', null],
    ])('%s', (_, jwt, expected) => {
      expect(whoWith(jwt)).toEqual(expected);
    });
    test('no auth state at all: null, nothing thrown; and the answer never carries the token', () => {
      expect(whoWith(null, null)).toBe(null);
      const jwt = tok({ sub: 6, exp: LIVE, username: 'someone', roles: 'su' });
      expect(Object.keys(whoWith(jwt)).sort()).toEqual(['sub', 'viewAs']);
      expect(JSON.stringify(whoWith(jwt))).not.toContain('sig');
    });
  });

  test('loadUserContext starts the notice after the two views were given their turn, and only through start()', () => {
    const block = cut('    async function loadUserContext() {', '    initAuth();');
    const draft = block.indexOf('window.ycDraftView.openPending()');
    const start = block.indexOf('try { if (window.ycAiInbox) window.ycAiInbox.start(); }');
    expect(draft).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(draft);
    expect(block.slice(start)).toMatch(/^try \{ if \(window\.ycAiInbox\) window\.ycAiInbox\.start\(\); \}\s*catch \(err\) \{ console\.error\("\[ai-inbox\] start failed:", err\); \}/);
    expect(INDEX.split('ycAiInbox.start(').length).toBe(2);
    expect(INDEX).not.toMatch(/ycAiInbox\.open\(/);            // the shell opens the list only through the launcher's page call
  });

  describe('logout() and ycLeaveHeldPage() stop it', () => {
    const LOGOUT = cut('    function logout() {', '    /**\n     * A file\'s sub-tab token');
    const WS = cut('    function ycLeaveHeldPage() {', '    function enableWorkspaceUrlSync() {');
    const runLogout = (mod) => {
      const log = [];
      const ycAiInbox = mod && { stop: () => { log.push('stop'); return mod.stop(); } };
      const window = { ycAiInbox, AUTH_STATE: { jwt: 'x', username: 'someone', loginInProgress: null }, scrollTo() {} };
      const store = { removeItem: (k) => log.push('remove ' + k) };
      const node = { style: {}, innerHTML: 'x' };
      new Function('window', 'Toast', 'localStorage', 'sessionStorage', 'clearViewAsStorage', 'AUTH_STATE', 'E', 'loginBlocking',
        'user', 'users', 'cases', 'contacts', 'appts', 'events', 'logs', 'offsets', LOGOUT + '\nlogout();')(
        window, { fire: () => log.push('toast') }, store, store, () => log.push('clearViewAs'), window.AUTH_STATE, () => node, () => log.push('loginBlocking'));
      return { log, window };
    };
    test('logout: stop() is called, before the sign-in box is asked for', () => {
      const { log, window } = runLogout({ stop: () => {} });
      expect(log.filter((x) => x === 'stop')).toEqual(['stop']);
      expect(log.indexOf('stop')).toBeGreaterThan(-1);
      expect(log.indexOf('stop')).toBeLessThan(log.indexOf('loginBlocking'));
      expect(window.AUTH_STATE.jwt).toBe(null);
    });
    test('logout: a stop() that throws, or no module at all, does not stop the sign-out', () => {
      const broken = runLogout({ stop: () => { throw new Error('broken'); } });
      expect([broken.window.AUTH_STATE.jwt, broken.log.includes('stop'), broken.log.includes('loginBlocking')]).toEqual([null, true, true]);
      const none = runLogout(undefined);
      expect([none.window.AUTH_STATE.jwt, none.log.includes('stop'), none.log.includes('loginBlocking')]).toEqual([null, false, true]);
    });
    const runLeave = (ycAiInbox) => {
      const order = [];
      const window = { ycAiInbox: ycAiInbox && { stop: () => { order.push('stop'); return ycAiInbox.stop(); } } };
      const location = { href: 'https://app.example.test/?files=c1&snippet=5', replace: (to) => order.push('replace ' + to) };
      new Function('window', 'location', 'sessionStorage', 'syncWorkspaceUrl', 'YC_LABEL_KEY', 'URL', WS + '\nycLeaveHeldPage();')(
        window, location, { removeItem: () => order.push('labels') }, {}, 'k', URL);
      return order;
    };
    test('leaving a held page: stop() first, then the page is replaced', () => {
      expect(runLeave({ stop: () => {} })).toEqual(['stop', 'labels', 'replace /?snippet=5']);
      expect(runLeave({ stop: () => { throw new Error('broken'); } })).toEqual(['stop', 'labels', 'replace /?snippet=5']);
      expect(runLeave(undefined)).toEqual(['labels', 'replace /?snippet=5']);
    });
  });
});
