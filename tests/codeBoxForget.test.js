// tests/codeBoxForget.test.js
//
// The Code window (public/js/ycCodeBox.js) at sign-out. The window keeps its typed draft, its output and the rows
// of a run for as long as the page lives; window.ycCodeBox.forget() is what the shell (public/index.html) calls so
// that the next person to sign in on this page reads none of it.
//
// The dialog half drives the REAL rendered controls in a JSDOM page, with the shell's apiSend stubbed at
// window.apiSend. Sealed runs: the box is a recording stand-in for run() (JSDOM has no worker) holding the REAL
// confirmRecord of public/js/ycSealedBox.js, and one test runs the real box to see its frame go. The shell half
// pins the two call sites in public/index.html on source and runs the lifted blocks.

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SRC = read('public/js/ycCodeBox.js');
const SEALED_SRC = read('public/js/ycSealedBox.js');
const INDEX = read('public/index.html');

// A rejection nobody handles, anywhere in the process while a test runs: a late run that writes on a session that
// is gone throws inside an async function, which is seen nowhere else.
const unhandled = [];
const onUnhandled = (e) => { unhandled.push(String((e && e.stack) || e)); };
beforeAll(() => { process.on('unhandledRejection', onUnhandled); });
afterAll(() => { process.removeListener('unhandledRejection', onUnhandled); });
beforeEach(() => { unhandled.length = 0; });

// box: null (not on the page), 'stub' (a recording run() with the real confirmRecord), 'real' (the real module)
function boot({ box = null, audit, finish = () => Promise.resolve({ status: 'success' }) } = {}) {
  const pageErrors = [];
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body>'
    + '<button id="launch" onclick="openCodeBox()">Code</button><input id="behind"></body></html>',
  { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://app.example.test/' });
  const w = dom.window;
  w.addEventListener('error', (e) => { pageErrors.push(String(e.message)); });
  const log = [];
  w.__log = log;
  w.apiSend = (url, method, payload) => {
    log.push(['apiSend', url, method, payload]);
    if (url === '/api/code-box/runs') {
      return audit ? audit(payload) : Promise.resolve({ status: 'success', run_id: 9, ...(payload.mode === 'sealed' ? { mode: 'sealed', lifetime_s: 1800 } : {}) });
    }
    if (/^\/api\/code-box\/runs\/\d+\/finish$/.test(url)) return finish(payload);
    return Promise.resolve({ from: url });
  };
  const runs = [];
  if (box) {
    w.firmData = { currentUser: { user: 6, roles: 'staff,su' } };
    w.eval(SEALED_SRC);
  }
  if (box === 'stub') {
    const real = w.ycSealedBox;
    w.ycSealedBox = { confirmRecord: real.confirmRecord, run(code, opts) {
      let settle;
      const rec = { code, opts, stopped: null, throwOnStop: false, settleOnStop: true,
        finish: (o) => settle(Object.assign({ ok: true, value: undefined, error: null, killed: null, line: null, calls: 0, asks: 0 }, o)) };
      rec.done = new Promise((r) => { settle = r; });
      runs.push(rec);
      return { done: rec.done, stop: (why) => {
        rec.stopped = why;
        if (rec.throwOnStop) throw new Error('the box is gone');
        if (rec.settleOnStop) rec.finish({ ok: false, killed: 'stopped' });
      } };
    } };
  }
  jest.spyOn(w.console, 'log').mockImplementation(() => {});
  w.eval(SRC);
  const d = w.document;
  const q = (s) => d.querySelector('#ycCodeBox ' + s);
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const type = (text) => { q('textarea').value = text; q('textarea').dispatchEvent(new w.Event('input', { bubbles: true })); };
  // everything of the window a person could read, as it stands in the DOM (open or closed)
  const seen = () => ({
    code: q('textarea').value,
    status: q('.ycb-status').textContent,
    out: q('.ycb-out').textContent,
    outHidden: q('.ycb-out').hidden,
    outError: q('.ycb-out').classList.contains('is-error'),
    record: d.querySelectorAll('#ycCodeBox .yc-sealed-record').length,
    rows: d.querySelectorAll('#ycCodeBox .ysr-row').length,
    copyHidden: q('.ycb-copy').hidden,
    stopHidden: q('.ycb-stop').hidden,
    sealed: q('.ycb-sealed').checked,
  });
  return { w, d, q, log, runs, flush, type, seen, pageErrors, close: () => w.close() };
}

const EMPTY = { code: '', status: '', out: '', outHidden: true, outError: false, record: 0, rows: 0, copyHidden: true, stopHidden: true, sealed: false };
// a fresh window after the next open: nothing to read, every control usable
function expectFresh(t) {
  expect(t.w.ycCodeBox.isOpen()).toBe(true);
  expect(t.q('').hidden).toBe(false);
  expect(t.seen()).toEqual(EMPTY);
  expect([t.q('.ycb-run').disabled, t.q('.ycb-clear').disabled, t.q('.ycb-sealed').disabled]).toEqual([false, false, false]);
  expect(t.d.activeElement).toBe(t.q('textarea'));
}
function expectQuiet(t) {
  expect(t.pageErrors).toEqual([]);
  expect(unhandled).toEqual([]);
}
const ev = (o) => Object.assign({ index: 1, phase: 'asked', method: 'POST', path: '/api/mail/send', outcome: null, status: null }, o);

describe('ycCodeBox.forget(): the draft, the output and the run', () => {
  let t;
  afterEach(() => { if (t) t.close(); t = null; });

  test('the API: forget and hasSession, no parameters, frozen', () => {
    t = boot();
    const api = t.w.ycCodeBox;
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.keys(api).sort()).toEqual(['CODE_MAX', '_compile', '_format', '_formatError', '_stopText', 'close', 'forget', 'hasSession', 'isOpen', 'open'].sort());
    expect([api.forget.length, api.hasSession.length]).toEqual([0, 0]);
  });

  test('before the window was ever built, and twice in a row: nothing thrown, no session', () => {
    t = boot();
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expect(() => t.w.ycCodeBox.forget()).not.toThrow();
    expect(t.d.getElementById('ycCodeBox')).toBeNull();          // forget builds nothing
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expect(t.w.ycCodeBox.isOpen()).toBe(false);
    t.d.getElementById('launch').click();
    expect(t.w.ycCodeBox.hasSession()).toBe(true);
    t.type('draft');
    t.w.ycCodeBox.forget();
    expect(() => t.w.ycCodeBox.forget()).not.toThrow();
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expect(t.seen()).toEqual(EMPTY);
    expectQuiet(t);
  });

  test('a draft typed and run as page code, then forget(): hidden, no session, nothing left in the DOM; the next open is a fresh window', async () => {
    t = boot();
    t.d.getElementById('launch').click();
    t.type("console.log('LOG-OF-THE-LAST-PERSON'); throw new Error('RESULT-OF-THE-LAST-PERSON');");
    t.q('.ycb-run').click();
    await t.flush();
    const before = t.seen();
    expect(before.out).toContain('LOG-OF-THE-LAST-PERSON');
    expect(before.out).toContain('RESULT-OF-THE-LAST-PERSON');
    expect([before.outHidden, before.outError, before.copyHidden]).toEqual([false, true, false]);
    expect(before.status).toMatch(/^Threw an error in \d+ ms\.$/);
    expect(t.w.ycCodeBox.hasSession()).toBe(true);

    t.w.ycCodeBox.forget();
    expect(t.q('').hidden).toBe(true);
    expect(t.w.ycCodeBox.isOpen()).toBe(false);
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expect(t.seen()).toEqual(EMPTY);                             // not only hidden: the text is gone from the page
    expect(t.d.body.innerHTML).not.toMatch(/LAST-PERSON/);
    // the buttons of a window that was forgotten do nothing
    t.q('.ycb-run').click();
    t.q('.ycb-copy').click();
    await t.flush();
    expect(t.log.filter((x) => x[1] === '/api/code-box/runs')).toHaveLength(1);

    t.d.getElementById('launch').click();
    expectFresh(t);
    // and Copy output has nothing of the last person's to take
    let copied = null;
    t.w.navigator.clipboard = { writeText: (text) => { copied = text; return Promise.resolve(); } };
    t.type('1+1');
    t.q('.ycb-run').click();
    await t.flush();
    t.q('.ycb-copy').click();
    await t.flush();
    expect(copied).toBe('2');
    expectQuiet(t);
  });

  test('closed (not open) when the person signs out: the kept draft and output go all the same', async () => {
    t = boot();
    t.w.openCodeBox();
    t.type("'KEPT-WHILE-CLOSED'");
    t.q('.ycb-run').click();
    await t.flush();
    t.q('.ycb-close').click();
    expect([t.w.ycCodeBox.isOpen(), t.w.ycCodeBox.hasSession()]).toEqual([false, true]);
    expect(t.seen().out).toBe('KEPT-WHILE-CLOSED');
    t.w.ycCodeBox.forget();
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expect(t.seen()).toEqual(EMPTY);
    t.w.openCodeBox();
    expectFresh(t);
  });

  test('the key guard goes with the window: a key behind it is swallowed while open and reaches the page after forget()', () => {
    t = boot();
    const behind = t.d.getElementById('behind');
    const heard = [];
    behind.addEventListener('keydown', (e) => { heard.push(e.key); });
    const press = () => behind.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    t.w.openCodeBox();
    press();
    expect(heard).toEqual([]);                                   // the guard works while the window is open
    expect(t.d.activeElement).toBe(t.q('textarea'));
    t.w.ycCodeBox.forget();
    behind.focus();
    press();
    expect(heard).toEqual(['k']);
    expect(t.d.activeElement).toBe(behind);                      // and focus is not pulled into a hidden editor
    expectQuiet(t);
  });

  test('page code still running at forget(): when it ends, none of its logs, result or status appears — closed, or after the next open', async () => {
    t = boot();
    t.w.openCodeBox();
    t.type("console.log('EARLY'); await new Promise(r => window.releaseRun = r); console.log('LATE-LOG'); return 'LATE-RESULT';");
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.seen().out).toBe('[log] EARLY\n');
    expect(t.q('.ycb-run').disabled).toBe(true);
    t.w.ycCodeBox.forget();
    expect(t.seen()).toEqual(EMPTY);
    t.w.releaseRun();
    await t.flush();
    expect(t.seen()).toEqual(EMPTY);
    expect(t.q('').hidden).toBe(true);
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expectQuiet(t);
    // the run's outcome is still recorded: the code did run
    expect(t.log[t.log.length - 1]).toEqual(['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'success', duration_ms: expect.any(Number) }]);
    await t.flush();
    expect(t.seen()).toEqual(EMPTY);                             // nor after the outcome was recorded
    t.w.openCodeBox();
    expectFresh(t);
    expect(t.d.body.innerHTML).not.toMatch(/EARLY|LATE-/);
  });

  test('page code that throws after forget(): the same nothing', async () => {
    t = boot();
    t.w.openCodeBox();
    t.type("await new Promise(r => window.releaseRun = r); throw new Error('LATE-ERROR');");
    t.q('.ycb-run').click();
    await t.flush();
    t.w.ycCodeBox.forget();
    t.w.releaseRun();
    await t.flush();
    expect(t.seen()).toEqual(EMPTY);
    expectQuiet(t);
    expect(t.log[t.log.length - 1][3]).toEqual({ status: 'error', duration_ms: expect.any(Number) });
  });

  test('the next person has already opened the window and typed: the last person\'s run ends into nothing of theirs', async () => {
    t = boot();
    t.w.openCodeBox();
    t.type("window.lateLog = () => console.log('LATE-CALLBACK'); await new Promise(r => window.releaseRun = r); console.log('LATE-LOG'); return 'LATE-RESULT';");
    t.q('.ycb-run').click();
    await t.flush();
    t.w.ycCodeBox.forget();
    t.w.openCodeBox();
    t.type('the next person\'s draft');
    const release = t.w.releaseRun;
    release();
    await t.flush();
    t.w.lateLog();
    expect(t.seen()).toEqual(Object.assign({}, EMPTY, { code: 'the next person\'s draft' }));
    expect([t.q('.ycb-run').disabled, t.q('.ycb-clear').disabled]).toEqual([false, false]);
    expectQuiet(t);
    // and their own run is theirs alone
    t.type("'MINE'");
    t.q('.ycb-run').click();
    await t.flush();
    t.w.lateLog();
    expect(t.seen().out).toBe('MINE');
    expect(t.seen().status).toMatch(/^Done in \d+ ms\.$/);
  });

  test('the next person is in the middle of a run of their own when the last person\'s ends: their lock and their output stand', async () => {
    t = boot();
    t.w.openCodeBox();
    t.type("await new Promise(r => window.releaseOld = r); return 'LATE-RESULT';");
    t.q('.ycb-run').click();
    await t.flush();
    t.w.ycCodeBox.forget();
    t.w.openCodeBox();
    t.type("console.log('NEW'); await new Promise(r => window.releaseNew = r); return 'NEW-RESULT';");
    t.q('.ycb-run').click();
    await t.flush();
    const mid = t.seen();
    expect(mid.out).toBe('[log] NEW\n');
    expect(mid.status).toBe('Running…');
    t.w.releaseOld();
    await t.flush();
    expect(t.seen()).toEqual(mid);
    expect([t.q('.ycb-run').disabled, t.q('.ycb-clear').disabled, t.q('.ycb-sealed').disabled]).toEqual([true, true, true]);   // still running: no second run can start
    t.w.releaseNew();
    await t.flush();
    expect(t.seen().out).toBe('[log] NEW\n\nNEW-RESULT');
    expect(t.q('.ycb-run').disabled).toBe(false);
    expectQuiet(t);
  });

  test('forget() while the run is still being recorded: the code never runs, and neither answer of the server draws anything', async () => {
    for (const answer of ['resolve', 'reject']) {
      let settle;
      t = boot({ audit: () => new Promise((res, rej) => { settle = answer === 'resolve' ? () => res({ status: 'success', run_id: 9 }) : () => rej(new Error('DOWN-FOR-THE-LAST-PERSON')); }) });
      t.w.openCodeBox();
      t.type("window.__log.push(['ran']); 'RESULT'");
      t.q('.ycb-run').click();
      await t.flush();
      expect(t.seen().status).toBe('Recording the run…');
      t.w.ycCodeBox.forget();
      t.w.openCodeBox();
      settle();
      await t.flush();
      expect(t.log.filter((x) => x[0] === 'ran')).toEqual([]);
      expectFresh(t);
      expectQuiet(t);
      t.close(); t = null;
    }
  });

  test('Copy output answered after forget(): no "Output copied." on a window that is no longer that person\'s', async () => {
    for (const answer of ['resolve', 'reject']) {
      t = boot();
      let settle;
      t.w.navigator.clipboard = { writeText: () => new Promise((res, rej) => { settle = answer === 'resolve' ? res : () => rej(new Error('denied')); }) };
      t.w.openCodeBox();
      t.type('1+1');
      t.q('.ycb-run').click();
      await t.flush();
      t.q('.ycb-copy').click();
      t.w.ycCodeBox.forget();
      t.w.openCodeBox();
      settle();
      await t.flush();
      expectFresh(t);
      expectQuiet(t);
      t.close(); t = null;
    }
    // the same person, the window still theirs: told as before
    t = boot();
    let ok;
    t.w.navigator.clipboard = { writeText: () => new Promise((res) => { ok = res; }) };
    t.w.openCodeBox();
    t.type('1+1');
    t.q('.ycb-run').click();
    await t.flush();
    t.q('.ycb-copy').click();
    ok();
    await t.flush();
    expect(t.seen().status).toBe('Output copied.');
  });
});

describe('ycCodeBox.forget(): a sealed run in flight', () => {
  let t;
  afterEach(() => { if (t) t.close(); t = null; });

  async function sealedRun(t2) {
    t2.w.openCodeBox();
    t2.q('.ycb-sealed').click();
    t2.type("return await apiSend('/api/mail/send', 'POST', {});");
    t2.q('.ycb-run').click();
    await t2.flush();
    expect(t2.runs).toHaveLength(1);
    return t2.runs[0];
  }

  test('forget() stops it; its rows, its output and its Stop button go; nothing it says afterwards is drawn', async () => {
    t = boot({ box: 'stub' });
    const run = await sealedRun(t);
    run.opts.onLog('log', ['SEALED-LOG']);
    run.opts.onConfirm(ev({ index: 1 }));
    run.opts.onConfirm(ev({ index: 2, phase: 'ended', outcome: 'sent_ok' }));
    const mid = t.seen();
    expect(mid.out).toBe('[log] SEALED-LOG\n');
    expect([mid.record, mid.rows, mid.stopHidden, mid.sealed]).toEqual([1, 2, false, true]);
    expect(mid.status).toMatch(/^Paused: waiting for your answer/);
    expect(t.d.body.textContent).toContain('POST /api/mail/send');

    t.w.ycCodeBox.forget();
    expect(run.stopped).toBe('stopped');
    expect(t.seen()).toEqual(EMPTY);
    expect(t.d.body.textContent).not.toContain('/api/mail/send');
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    await t.flush();                                             // the box answers "stopped": drawn nowhere
    run.opts.onLog('log', ['LATE-SEALED-LOG']);
    run.opts.onConfirm(ev({ index: 3 }));
    run.opts.onConfirm(ev({ index: 1, phase: 'ended', outcome: 'run_ended' }));
    await t.flush();
    expect(t.seen()).toEqual(EMPTY);
    expect(t.q('').hidden).toBe(true);
    expectQuiet(t);

    t.w.openCodeBox();
    expectFresh(t);
    expect(t.q('.ycb-mode').hidden).toBe(false);                 // still offered to this superuser, and off
    run.opts.onLog('log', ['LATER-STILL']);
    run.opts.onConfirm(ev({ index: 4 }));
    expect(t.seen()).toEqual(EMPTY);
  });

  test('a run whose stop throws, or never answers: forget() still clears everything and throws nothing', async () => {
    for (const how of ['throwOnStop', 'silent']) {
      t = boot({ box: 'stub' });
      const run = await sealedRun(t);
      run.opts.onConfirm(ev({ index: 1 }));
      if (how === 'throwOnStop') run.throwOnStop = true; else run.settleOnStop = false;
      expect(() => t.w.ycCodeBox.forget()).not.toThrow();
      expect(run.stopped).toBe('stopped');
      expect(t.w.ycCodeBox.hasSession()).toBe(false);
      expect(t.seen()).toEqual(EMPTY);
      await t.flush();
      expectQuiet(t);
      t.close(); t = null;
    }
  });

  test('a forgotten run that ends late does not hide the Stop button of the next person\'s run', async () => {
    t = boot({ box: 'stub' });
    const old = await sealedRun(t);
    old.settleOnStop = false;                    // a box whose stop does not answer at once
    t.w.ycCodeBox.forget();
    t.w.openCodeBox();
    t.q('.ycb-sealed').click();
    t.type("return await apiSend('/api/tasks', 'GET');");
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.runs).toHaveLength(2);
    expect(t.seen()).toMatchObject({ status: 'Running…', stopHidden: false });
    old.finish({ ok: true, value: 'OLD-RESULT' });
    await t.flush();
    expect(t.seen()).toMatchObject({ status: 'Running…', stopHidden: false, out: '' });
    expectQuiet(t);
  });

  test('a sealed run that already ended: forget() has nothing to stop, and its rows and result go', async () => {
    t = boot({ box: 'stub' });
    const run = await sealedRun(t);
    run.opts.onConfirm(ev({ index: 1, phase: 'ended', outcome: 'declined' }));
    run.finish({ ok: true, value: 'SEALED-RESULT' });
    await t.flush();
    expect(t.seen()).toMatchObject({ out: 'SEALED-RESULT', rows: 1, stopHidden: true, sealed: true });
    t.w.ycCodeBox.forget();
    expect(run.stopped).toBeNull();
    expect(t.seen()).toEqual(EMPTY);
    t.w.openCodeBox();
    expectFresh(t);
  });

  test('the real box: the run\'s frame is on the page until forget(), and gone after it', async () => {
    t = boot({ box: 'real' });
    t.w.openCodeBox();
    t.q('.ycb-sealed').click();
    t.type('return 1;');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.d.querySelectorAll('iframe.yc-sealed-frame')).toHaveLength(1);
    expect(t.seen()).toMatchObject({ status: 'Running…', stopHidden: false, record: 1 });
    t.w.ycCodeBox.forget();
    expect(t.d.querySelectorAll('iframe.yc-sealed-frame')).toHaveLength(0);
    await t.flush();
    expect(t.seen()).toEqual(EMPTY);
    expect(t.w.ycCodeBox.hasSession()).toBe(false);
    expectQuiet(t);
    // the run's outcome is still recorded
    expect(t.log[t.log.length - 1]).toEqual(['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'error', duration_ms: expect.any(Number) }]);
    t.w.openCodeBox();
    expectFresh(t);
  });
});

describe('the shell (public/index.html): when the Code window is forgotten', () => {
  const LOGIN = INDEX.slice(INDEX.indexOf('async function login(username, password) {'), INDEX.indexOf('// ── Sending while the firm is closed'));
  const LOGOUT = INDEX.slice(INDEX.indexOf('    function logout() {'), INDEX.indexOf('loginBlocking();', INDEX.indexOf('    function logout() {')));
  // the shell's own token reader
  const getJwtPayload = new Function(INDEX.slice(INDEX.indexOf('    function getJwtPayload(token) {'), INDEX.indexOf('    function isJwtExpired(token) {')) + '\nreturn getJwtPayload;')();
  const tok = (payload) => 'h.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.s';

  const loginBlock = () => {
    const a = LOGIN.indexOf('// And for the Code window, open or closed'), b = LOGIN.indexOf('// The page has a holder (PAGE_HOLDER): only that person carries on');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return new Function('window', 'AUTH_STATE', 'getJwtPayload', 'data', LOGIN.slice(a, b));
  };
  const logoutBlock = () => {
    const a = LOGOUT.indexOf('// The Code window keeps its draft and output while the page lives'), b = LOGOUT.indexOf('if (window.AUTH_STATE) {');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return new Function('window', LOGOUT.slice(a, b));
  };

  test('the two places, and no other: logout, and a sign-in as someone else with its fail-closed catch', () => {
    expect(INDEX.split('ycCodeBox.forget();').length).toBe(4);
    expect(INDEX.split('ycCodeBox.hasSession()').length).toBe(2);
    expect(LOGOUT.split('ycCodeBox.forget();').length).toBe(2);
    expect(LOGIN.split('ycCodeBox.forget();').length).toBe(3);
    expect(LOGOUT).toContain('if (window.ycCodeBox) window.ycCodeBox.forget();');
    // decided BEFORE the old token is replaced, and only after the server accepted the sign-in
    expect(LOGIN.indexOf('AUTH_STATE.jwt = data.token;')).toBeGreaterThan(LOGIN.indexOf('window.ycCodeBox.hasSession()'));
    expect(LOGIN.indexOf('throw new Error(data.error || "Login failed");')).toBeLessThan(LOGIN.indexOf('window.ycCodeBox.hasSession()'));
    expect(LOGIN.indexOf('throw new Error(data.error || "Login failed");')).toBeGreaterThan(-1);
    // logout clears the token after it, in the same function
    expect(LOGOUT.indexOf('AUTH_STATE.jwt = null;')).toBeGreaterThan(LOGOUT.indexOf('window.ycCodeBox.forget();'));
  });

  test('logout forgets it; a page without the module, or a forget that throws, does not stop the logout', () => {
    const block = logoutBlock();
    let forgot = 0;
    block({ ycCodeBox: { forget: () => { forgot++; } } });
    expect(forgot).toBe(1);
    expect(() => block({})).not.toThrow();
    expect(() => block({ ycCodeBox: { forget: () => { forgot++; throw new Error('broken'); } } })).not.toThrow();
    expect(forgot).toBe(2);
  });

  test('a sign-in: the same person keeps the draft; someone else, a View-as token, an unreadable token and a check that throws all forget', () => {
    const block = loginBlock();
    const outcome = ({ session = true, was, now, decode = getJwtPayload, hasSession }) => {
      let forgot = 0;
      const w = { ycCodeBox: { hasSession: hasSession || (() => session), forget: () => { forgot++; } } };
      block(w, { jwt: was }, decode, { token: now });
      return forgot;
    };
    expect(outcome({ was: tok({ sub: 6 }), now: tok({ sub: 6 }) })).toBe(0);
    expect(outcome({ was: tok({ sub: 6 }), now: tok({ sub: '6' }) })).toBe(0);
    expect(outcome({ was: tok({ sub: 6 }), now: tok({ sub: 7 }) })).toBe(1);
    expect(outcome({ was: tok({ sub: 6 }), now: tok({ sub: 66 }) })).toBe(1);
    expect(outcome({ was: tok({ sub: 6, view_as: true }), now: tok({ sub: 6 }) })).toBe(1);
    expect(outcome({ was: tok({ sub: 6, view_as: false }), now: tok({ sub: 6 }) })).toBe(0);
    expect(outcome({ was: null, now: tok({ sub: 6 }) })).toBe(1);                    // logged out, or never signed in
    expect(outcome({ was: 'not-a-token', now: tok({ sub: 6 }) })).toBe(1);
    expect(outcome({ was: tok({ sub: 6 }), now: 'not-a-token' })).toBe(1);
    expect(outcome({ was: tok({ sub: 6 }), now: tok({ sub: 6 }), decode: () => { throw new Error('bad token'); } })).toBe(1);
    expect(outcome({ was: tok({ sub: 6 }), now: tok({ sub: 6 }), hasSession: () => { throw new Error('broken'); } })).toBe(1);
    // nothing kept: nothing to forget, whoever signs in
    expect(outcome({ session: false, was: tok({ sub: 6 }), now: tok({ sub: 7 }) })).toBe(0);
    expect(outcome({ session: false, was: null, now: tok({ sub: 7 }) })).toBe(0);
    // the module not loaded, and a forget that throws inside the catch: nothing thrown, the sign-in goes on
    expect(() => block({}, { jwt: tok({ sub: 6 }) }, getJwtPayload, { token: tok({ sub: 7 }) })).not.toThrow();
    expect(() => block({ ycCodeBox: { hasSession: () => { throw new Error('a'); }, forget: () => { throw new Error('b'); } } },
      { jwt: null }, getJwtPayload, { token: tok({ sub: 7 }) })).not.toThrow();
  });

  test('the two blocks against the real window: a closed draft survives the same person\'s sign-in and no one else\'s, and logout', async () => {
    const t = boot();
    try {
      const login = loginBlock(), logout = logoutBlock();
      const draft = () => { t.w.openCodeBox(); const v = t.q('textarea').value; t.w.ycCodeBox.close(); return v; };
      t.w.openCodeBox();
      t.type("'THE-DRAFT'");
      t.q('.ycb-run').click();
      await t.flush();
      t.w.ycCodeBox.close();
      login(t.w, { jwt: tok({ sub: 6 }) }, getJwtPayload, { token: tok({ sub: 6 }) });
      expect(t.w.ycCodeBox.hasSession()).toBe(true);
      expect(draft()).toBe("'THE-DRAFT'");
      expect(t.q('.ycb-out').textContent).toBe('THE-DRAFT');
      login(t.w, { jwt: tok({ sub: 6 }) }, getJwtPayload, { token: tok({ sub: 7 }) });
      expect(t.w.ycCodeBox.hasSession()).toBe(false);
      expect(t.seen()).toEqual(EMPTY);
      expect(draft()).toBe('');
      t.w.openCodeBox();
      t.type('another draft');
      logout(t.w);
      expect(t.w.ycCodeBox.hasSession()).toBe(false);
      expect(t.q('').hidden).toBe(true);
      expect(t.seen()).toEqual(EMPTY);
    } finally {
      t.close();
    }
  });
});
