// tests/codeBoxSealed.test.js
//
// Sealed mode of the Code window (snippet box S1), the parts jest can hold:
//   - POST /api/code-box/runs with mode 'sealed': the REAL router + requireAuth
//     on an express app with a stub db (no pool, no .env);
//   - the host's validators (public/js/ycSealedBox.js _validPath / _checkCall),
//     the real file evaluated in a JSDOM page;
//   - the dialog (public/js/ycCodeBox.js): the Sealed switch, what it sends,
//     what it refuses to run, Stop, and the result text — the real rendered
//     controls, with window.ycSealedBox replaced by a recording stand-in
//     (JSDOM loads no frame and has no worker; the real box in a real browser
//     is tests/codeBoxSealed.browser.test.js).
// The stored-row predicates of a live run are tests/codeBox.mysql.test.js.

'use strict';

process.env.JWT_SECRET = 'code-box-sealed-test-secret';
process.env.JWT_VERSION = '1';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const BOX_SRC = fs.readFileSync(path.join(ROOT, 'public/js/ycCodeBox.js'), 'utf8');
const SEALED_SRC = fs.readFileSync(path.join(ROOT, 'public/js/ycSealedBox.js'), 'utf8');
const router = require('../routes/api.codeBox');
const { RUN_LIFETIME_MIN } = require('../lib/codeRunGate');

// ─────────────────────────────────────────────────────────────────────────
// the route

function makeDb({ users = {}, failUsers = false } = {}) {
  const audits = [], reads = [];
  return {
    audits, reads,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
      if (/^SELECT user_auth, roles FROM users WHERE user = \? LIMIT 1$/.test(s)) {
        reads.push(params);
        if (failUsers) throw new Error('db down');
        const row = users[params[0]];
        return [row ? [row] : []];
      }
      if (/INSERT INTO admin_audit_log/.test(s)) {
        const [tool, user_id, username, route, method, status, , , , , details] = params;
        audits.push({ tool, user_id, username, route, method, status, details: JSON.parse(details) });
        return [{ insertId: audits.length }];
      }
      throw new Error('unscripted query: ' + s);
    },
  };
}

function token({ sub = 6, username = 'it', roles = ['staff', 'su'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra },
    process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function post(db, body, tok) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/code-box/runs',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Authorization: 'Bearer ' + tok } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
      });
      req.on('error', reject);
      req.end(payload);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const SU_ROW = { user_auth: 'authorized', roles: 'staff,su' };
const REFUSED = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };

describe('POST /api/code-box/runs, mode sealed', () => {
  test('a superuser by the stored row: the row records mode sealed, the answer says so and names the lifetime', async () => {
    const db = makeDb({ users: { 6: SU_ROW } });
    const r = await post(db, { code: 'return 1;', mode: 'sealed' }, token());
    expect(r).toEqual({ status: 200, body: { status: 'success', run_id: 1, mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60 } });
    expect(db.reads).toEqual([[6]]);
    expect(db.audits).toEqual([{ tool: 'code_box', user_id: 6, username: 'it', route: '/api/code-box/runs', method: 'POST',
      status: 'run', details: { code: 'return 1;', mode: 'sealed' } }]);
  });

  test('the token\'s roles do not decide it: su in the token but not in the row is refused, and the reverse is allowed', async () => {
    for (const row of [{ user_auth: 'authorized', roles: 'staff' }, { user_auth: 'disabled', roles: 'staff,su' }, { user_auth: 'authorized', roles: '' }, undefined]) {
      const db = makeDb({ users: row ? { 6: row } : {} });
      expect(await post(db, { code: '1', mode: 'sealed' }, token({ roles: ['staff', 'su'] }))).toEqual(REFUSED);
      expect(db.reads).toEqual([[6]]);
      expect(db.audits).toEqual([]);
    }
    const db = makeDb({ users: { 6: SU_ROW } });
    expect((await post(db, { code: '1', mode: 'sealed' }, token({ roles: ['staff'] }))).status).toBe(200);
  });

  test('the row cannot be read: 500, nothing recorded, nothing opened', async () => {
    const db = makeDb({ users: { 6: SU_ROW }, failUsers: true });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await post(db, { code: '1', mode: 'sealed' }, token());
    err.mockRestore();
    expect(r.status).toBe(500);
    expect(r.body.mode).toBeUndefined();
    expect(db.audits).toEqual([]);
  });

  test('under View-as (read-only, the one kind that reaches this route): refused before any row is read, though both people are superusers', async () => {
    const db = makeDb({ users: { 2: SU_ROW, 6: SU_ROW } });
    const t = token({ sub: 2, username: 'staff', extra: { view_as: true, view_as_mode: 'readonly', act: { sub: '6', username: 'it' } } });
    expect(await post(db, { code: '1', mode: 'sealed' }, t)).toEqual(REFUSED);
    expect(db.reads).toEqual([]);
    expect(db.audits).toEqual([]);
    // the same token still opens a page-mode run, recorded as before
    expect((await post(db, { code: '1' }, t)).status).toBe(200);
    expect(db.audits[0].details).toEqual({ code: '1', target_user_id: 2, target_username: 'staff' });
  });

  test('mode is one of two words: anything else is a 400 and records nothing', async () => {
    const db = makeDb({ users: { 6: SU_ROW } });
    for (const mode of [['sealed'], 'Sealed', 'SEALED', ' sealed', '', null, 1, true, {}, { toString: 'sealed' }, 'box']) {
      const r = await post(db, { code: '1', mode }, token());
      expect([JSON.stringify(mode), r.status]).toEqual([JSON.stringify(mode), 400]);
    }
    expect(db.audits).toEqual([]);
    expect(db.reads).toEqual([]);
  });

  test('page mode is untouched: no mode or mode page stores exactly {code}, reads no user row, and answers without mode', async () => {
    const db = makeDb({});
    for (const body of [{ code: '1' }, { code: '1', mode: 'page' }]) {
      expect(await post(db, body, token({ sub: 2, username: 'staff', roles: ['staff'] }))).toEqual({ status: 200, body: { status: 'success', run_id: db.audits.length } });
    }
    expect(db.audits.map((a) => a.details)).toEqual([{ code: '1' }, { code: '1' }]);
    expect(db.reads).toEqual([]);
  });
});

// The handler's own refusals, apart from the superuser read: the route's final
// handler is called with an identity the gate would have built, a stored row that
// IS a superuser's, and no connection context — so only the clause under test refuses.
describe('POST /api/code-box/runs, mode sealed: who is refused whatever the stored row says', () => {
  const layer = router.stack.find((l) => l.route && l.route.path === '/api/code-box/runs' && l.route.methods.post);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const ask = async (auth) => {
    const db = makeDb({ users: { 6: SU_ROW } });
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await handler({ body: { code: 'return 1;', mode: 'sealed' }, auth: { userId: 6, username: 'it', ...auth }, db, headers: {}, socket: {}, originalUrl: '/api/code-box/runs', method: 'POST' }, res);
    return { out, db };
  };
  test('the plain identity is let through by this handler (so each case below is refused by its own clause)', async () => {
    const { out, db } = await ask({});
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ mode: 'sealed', run_id: 1 });
    expect(db.audits).toHaveLength(1);
  });
  test.each([
    ['a connected AI app\'s token', { mcpGrant: { id: 3 } }],
    ['a View-as session', { viewAs: true }],
    ['a View-as session, by its actor', { impersonator: { userId: 1, username: 'x' } }],
  ])('%s: 403, no row written', async (_n, auth) => {
    const { out, db } = await ask(auth);
    expect(out).toEqual(REFUSED);
    expect(db.audits).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// the host's validators

describe('ycSealedBox validators', () => {
  let w;
  beforeAll(() => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'dangerously', url: 'https://app.example.test/' });
    w = dom.window;
    w.eval(SEALED_SRC);
  });
  afterAll(() => w.close());

  test('the object is frozen and names the header, the frame and the limits', () => {
    expect(Object.isFrozen(w.ycSealedBox)).toBe(true);
    expect(Object.isFrozen(w.ycSealedBox.LIMITS)).toBe(true);
    expect(w.ycSealedBox.HEADER.toLowerCase()).toBe(require('../lib/codeRunRules').HEADER);
    expect(w.ycSealedBox.FRAME_URL).toBe(require('../lib/codeBoxFrame').FRAME_PATH);
    expect(JSON.parse(JSON.stringify(w.ycSealedBox.LIMITS))).toEqual({ calls: 200, asks: 5, messages: 3000, path: 2000, body: 1000000,
      question: 500, logArgs: 50, errorText: 4000, wallMs: 600000, readyMs: 8000 });
    // the client's time limit ends a run before the server stops honouring its tag
    expect(w.ycSealedBox.LIMITS.wallMs).toBeLessThan(RUN_LIFETIME_MIN * 60 * 1000);
  });

  test.each([
    '/api/cases/1', '/api/contacts?search=a%20b&x=http://y//z', '/a', '/', '/api/x?next=//evil.test', '/' + 'a'.repeat(1999),
  ])('path accepted: %s', (p) => { expect(w.ycSealedBox._validPath(p)).toBe(true); });

  test.each([
    ['empty', ''], ['relative', 'api/x'], ['protocol-relative', '//evil.test/x'], ['absolute', 'https://evil.test/x'],
    ['absolute, this origin', 'https://app.example.test/api/x'], ['backslash', '/\\evil.test/x'], ['backslash later', '/api\\x'],
    ['double slash in the path', '/api//x'], ['fragment', '/api/x#y'], ['tab', '/api/\tx'], ['newline', '/api/\nx'], ['NUL', '/api/\u0000x'],
    ['DEL', '/api/\u007fx'], ['leading space', ' /api/x'], ['too long', '/' + 'a'.repeat(2000)], ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,x'], ['number', 5], ['null', null], ['undefined', undefined], ['array', ['/api/x']], ['object', { toString: () => '/api/x' }],
    ['String object', Object('/api/x')],
  ])('path refused: %s', (_n, p) => { expect(w.ycSealedBox._validPath(p)).toBe(false); });

  test('a call: five methods in upper case, nothing else', () => {
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) expect(w.ycSealedBox._checkCall(m, '/x').ok).toBe(true);
    for (const m of ['get', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT', '', ' GET', 'GET ', null, undefined, 1, ['GET'], 'toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect([String(m), w.ycSealedBox._checkCall(m, '/x')]).toEqual([String(m), { ok: false, why: 'method' }]);
    }
    expect(w.ycSealedBox._checkCall('GET', '//evil.test')).toEqual({ ok: false, why: 'path' });
  });

  test('a body: nothing, or an object or array that is JSON; the door gets a COPY', () => {
    const c = w.ycSealedBox._checkCall;
    expect(c('GET', '/x')).toEqual({ ok: true, method: 'GET', path: '/x', body: null });
    expect(c('GET', '/x', null)).toEqual({ ok: true, method: 'GET', path: '/x', body: null });
    const body = { a: [1, { b: null }], when: new Date(0) };
    const r = c('POST', '/x', body);
    expect(r.ok).toBe(true);
    expect(r.body).not.toBe(body);
    expect(r.body).toEqual({ a: [1, { b: null }], when: '1970-01-01T00:00:00.000Z' });
    expect(c('PUT', '/x', [1, 2]).body).toEqual([1, 2]);
    for (const bad of ['a string', 5, true, 10n, Symbol('s'), () => 1]) expect(c('POST', '/x', bad)).toEqual({ ok: false, why: 'body' });
    const cyc = {}; cyc.self = cyc;
    expect(c('POST', '/x', cyc)).toEqual({ ok: false, why: 'body' });
    expect(c('POST', '/x', { n: 10n })).toEqual({ ok: false, why: 'body' });
    expect(c('POST', '/x', { toJSON() { return undefined; } })).toEqual({ ok: false, why: 'body' });
    expect(c('POST', '/x', { toJSON() { return 'text'; } })).toEqual({ ok: false, why: 'body' });
    expect(c('POST', '/x', { toJSON() { throw new Error('no'); } })).toEqual({ ok: false, why: 'body' });
    expect(c('POST', '/x', { s: 'x'.repeat(1000000) })).toEqual({ ok: false, why: 'body size' });
    expect(c('POST', '/x', { s: 'x'.repeat(999990) }).ok).toBe(true);
  });

  test('run() refuses to start without a string of code and a positive whole run id', () => {
    for (const id of [undefined, null, 0, -1, 1.5, '7', NaN, Infinity]) expect(() => w.ycSealedBox.run('1', { runId: id })).toThrow(/run id/);
    expect(() => w.ycSealedBox.run(5, { runId: 1 })).toThrow(/code must be a string/);
    expect(w.document.querySelectorAll('iframe')).toHaveLength(0);
  });

  test('a run makes one hidden, locked frame at the frame URL and removes it when stopped', async () => {
    const h = w.ycSealedBox.run('1', { runId: 3 });
    const frames = w.document.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    const f = frames[0];
    expect(f.getAttribute('sandbox')).toBe('allow-scripts');
    expect(f.getAttribute('src')).toBe('/code-box/frame');
    expect(f.hidden).toBe(true);
    expect(f.style.display).toBe('none');
    expect(f.hasAttribute('allow')).toBe(false);
    expect(f.hasAttribute('srcdoc')).toBe(false);
    h.stop();
    expect(await h.done).toEqual({ ok: false, value: undefined, error: null, killed: 'stopped', line: null, calls: 0, asks: 0 });
    expect(w.document.querySelectorAll('iframe')).toHaveLength(0);
    h.stop('again');                                   // a second stop changes nothing
    expect((await h.done).killed).toBe('stopped');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// what the door relies on in the shell's apiSend (public/index.html), pinned on source:
// the fourth argument's headers ride every send of the request, its retries included.

describe('the shell transport the door uses', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const start = html.indexOf('async function apiSend(endpoint, method = "GET", payload = null, extraHeaders = {}, opts = {}) {');
  const fn = html.slice(start, html.indexOf('if (res.status === 204) return null;', start));
  test('extraHeaders are spread into the one options object that every fetch of the call reuses', () => {
    expect(start).toBeGreaterThan(0);
    expect(fn.length).toBeGreaterThan(1000);
    expect(fn).toMatch(/headers: \{\s*"Authorization": `Bearer \$\{window\.AUTH_STATE\.jwt\}`,\s*"Content-Type": "application\/json",\s*\.\.\.extraHeaders\s*\}/);
    // the first send, the step-up retry, the re-login retry, the closed-firm retry: all the same url and options
    expect(fn.split('await fetch(url, options)')).toHaveLength(5);
    expect(fn.split('fetch(')).toHaveLength(5);
    expect(fn).not.toMatch(/options\.headers\s*=|options\s*=\s*\{[^]*options\s*=\s*\{/);
  });
  test('the shell loads the box after the Code window, once', () => {
    expect(html.split('<script src="/js/ycSealedBox.js"></script>')).toHaveLength(2);
    expect(html.indexOf('<script src="/js/ycSealedBox.js"></script>')).toBeGreaterThan(html.indexOf('<script src="/js/ycCodeBox.js"></script>'));
  });
});

// ─────────────────────────────────────────────────────────────────────────
// the dialog

function boot({ roles = 'staff,su', viewAs = false, box = true, audit, finish = () => Promise.resolve({ status: 'success' }) } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body' + (viewAs ? ' class="view-as-active"' : '') + '>'
    + '<button id="launch" onclick="openCodeBox()">Code</button></body></html>', { runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  const log = [];
  w.__log = log;
  if (roles !== null) w.firmData = { currentUser: { user: 6, roles } };
  w.apiSend = (url, method, payload) => {
    log.push(['apiSend', url, method, payload]);
    if (url === '/api/code-box/runs') return audit ? audit(payload) : Promise.resolve({ status: 'success', run_id: 9, ...(payload.mode === 'sealed' ? { mode: 'sealed', lifetime_s: 1800 } : {}) });
    if (/^\/api\/code-box\/runs\/\d+\/finish$/.test(url)) return finish(payload);
    return Promise.resolve({ from: url });
  };
  const runs = [];
  if (box) {
    w.ycSealedBox = { run(code, opts) {
      let settle;
      const rec = { code, opts, stopped: null, finish: (o) => settle(Object.assign({ ok: true, value: undefined, error: null, killed: null, line: null, calls: 0, asks: 0 }, o)) };
      rec.done = new Promise((r) => { settle = r; });
      runs.push(rec);
      log.push(['box.run', code, opts.runId]);
      return { done: rec.done, stop: (why) => { rec.stopped = why === undefined ? 'stopped' : why; rec.finish({ ok: false, killed: 'stopped' }); } };
    } };
  }
  w.eval(BOX_SRC);
  const d = w.document;
  const q = (s) => d.querySelector('#ycCodeBox ' + s);
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const type = (text) => { q('textarea').value = text; q('textarea').dispatchEvent(new w.Event('input', { bubbles: true })); };
  const seal = (on = true) => { if (q('.ycb-sealed').checked !== on) q('.ycb-sealed').click(); };
  return { w, d, q, log, runs, flush, type, seal, close: () => w.close() };
}

describe('the Code dialog, Sealed switch', () => {
  let t;
  afterEach(() => { if (t) t.close(); t = null; });

  test('offered to a superuser only, off by default, with a note that appears when it is on', () => {
    t = boot();
    t.w.openCodeBox();
    expect(t.q('.ycb-mode').hidden).toBe(false);
    expect(t.q('.ycb-sealed').type).toBe('checkbox');
    expect(t.q('.ycb-sealed').checked).toBe(false);
    expect(t.q('.ycb-sealed').closest('label').textContent).toBe('Sealed');
    expect(t.q('.ycb-mode-note').hidden).toBe(true);
    expect(t.q('.ycb-stop').hidden).toBe(true);
    const page = t.q('textarea').placeholder;
    t.seal();
    expect(t.q('.ycb-mode-note').hidden).toBe(false);
    expect(t.q('.ycb-mode-note').textContent).toBe('Runs in a locked box, not as page code. It has apiSend(path, method, body), ask(question) and console — nothing else.');
    expect(t.q('textarea').placeholder).not.toBe(page);
    expect(t.q('textarea').placeholder).toMatch(/apiSend\(/);
    t.seal(false);
    expect(t.q('.ycb-mode-note').hidden).toBe(true);
    expect(t.q('textarea').placeholder).toBe(page);
  });

  test.each([
    ['plain staff', { roles: 'staff' }],
    ['a role that only contains the letters', { roles: 'staff,super,suite' }],
    ['no user loaded', { roles: null }],
    ['under View-as, though the roles say su', { viewAs: true }],
    ['the box script is not on the page', { box: false }],
  ])('not offered: %s — and Run is the page-mode run, unchanged', async (_n, opts) => {
    t = boot(opts);
    t.w.openCodeBox();
    expect(t.q('.ycb-mode').hidden).toBe(true);
    expect(t.w.getComputedStyle(t.q('.ycb-mode')).display).toBe('none');
    t.type('(window.__log.push(["ran as page code"]), 2)');
    t.q('.ycb-sealed').checked = true;                 // a hidden switch ticked by hand: no run of either kind
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.q('.ycb-status').textContent).toBe('Sealed is no longer available here. Clear the draft to run it as page code.');
    expect(t.log).toEqual([]);
    expect(t.runs).toEqual([]);
    t.q('.ycb-sealed').checked = false;
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log).toEqual([
      ['apiSend', '/api/code-box/runs', 'POST', { code: '(window.__log.push(["ran as page code"]), 2)' }],
      ['ran as page code'],
      ['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'success', duration_ms: expect.any(Number) }],
    ]);
    expect(t.runs).toEqual([]);
  });

  test('a superuser with the switch off: page mode exactly as before (no mode sent, the box is not used)', async () => {
    t = boot();
    t.w.openCodeBox();
    t.type('(window.__log.push(["ran as page code"]), 2)');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log[0]).toEqual(['apiSend', '/api/code-box/runs', 'POST', { code: '(window.__log.push(["ran as page code"]), 2)' }]);
    expect(t.log[1]).toEqual(['ran as page code']);
    expect(t.runs).toEqual([]);
    expect(t.q('.ycb-out').textContent).toBe('2');
  });

  test('sealed: the run is recorded with mode sealed FIRST, the text goes to the box with the run id, and never runs as page code', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    const code = "window.__log.push(['ran as page code']);\nconst c = await apiSend('/api/cases/5', 'GET');\nreturn c;";
    t.type(code);
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log).toEqual([
      ['apiSend', '/api/code-box/runs', 'POST', { code, mode: 'sealed' }],
      ['box.run', code, 9],
    ]);
    expect(Object.keys(t.runs[0].opts).sort()).toEqual(['onLog', 'runId']);
    expect(t.q('.ycb-status').textContent).toBe('Running…');
    expect(t.q('.ycb-stop').hidden).toBe(false);
    expect(t.q('.ycb-run').disabled).toBe(true);
    expect(t.q('.ycb-sealed').disabled).toBe(true);
    t.runs[0].opts.onLog('warn', ['from the box', { n: 1 }]);
    expect(t.q('.ycb-out').textContent).toBe('[warn] from the box {\n  "n": 1\n}\n');
    t.runs[0].finish({ ok: true, value: { id: 5, list: [1, 2] }, calls: 1 });
    await t.flush();
    expect(t.q('.ycb-out').textContent).toBe('[warn] from the box {\n  "n": 1\n}\n\n{\n  "id": 5,\n  "list": [\n    1,\n    2\n  ]\n}');
    expect(t.q('.ycb-out').classList.contains('is-error')).toBe(false);
    expect(t.q('.ycb-status').textContent).toMatch(/^Done in \d+ ms\.$/);
    expect(t.q('.ycb-stop').hidden).toBe(true);
    expect(t.q('.ycb-run').disabled).toBe(false);
    expect(t.q('.ycb-sealed').disabled).toBe(false);
    expect(t.log[2]).toEqual(['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'success', duration_ms: expect.any(Number) }]);
    expect(t.log.filter((x) => x[0] === 'ran as page code')).toEqual([]);
  });

  test('sealed: one expression is sent as a return, so its value shows as in page mode', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type("apiSend('/api/users/me', 'GET') // who");
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log[0][3]).toEqual({ code: "apiSend('/api/users/me', 'GET') // who", mode: 'sealed' });   // the record holds what was typed
    expect(t.runs[0].code).toBe("return (apiSend('/api/users/me', 'GET') // who\n);");
  });

  test.each([
    ['an answer without mode (a server that predates sealed runs)', { status: 'success', run_id: 9 }],
    ['mode page', { status: 'success', run_id: 9, mode: 'page' }],
    ['mode in another spelling', { status: 'success', run_id: 9, mode: 'Sealed' }],
    ['mode as an array', { status: 'success', run_id: 9, mode: ['sealed'] }],
    ['no run id', { status: 'success', mode: 'sealed' }],
    ['a run id that is not a positive whole number', { status: 'success', mode: 'sealed', run_id: '9' }],
    ['zero', { status: 'success', mode: 'sealed', run_id: 0 }],
    ['not success', { status: 'error', mode: 'sealed', run_id: 9 }],
  ])('sealed: NOTHING runs on %s', async (_n, answer) => {
    t = boot({ audit: () => Promise.resolve(answer) });
    t.w.openCodeBox();
    t.seal();
    t.type('window.__log.push(["ran as page code"])');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.runs).toEqual([]);
    expect(t.log).toHaveLength(1);
    expect(t.q('.ycb-status').textContent).toBe('Not run: the run could not be recorded.');
    expect(t.q('.ycb-out').classList.contains('is-error')).toBe(true);
    expect(t.q('.ycb-run').disabled).toBe(false);
    expect(t.q('.ycb-sealed').disabled).toBe(false);
    expect(t.q('.ycb-stop').hidden).toBe(true);
  });

  test('sealed: a refusal from the server (403) runs nothing', async () => {
    t = boot({ audit: () => Promise.reject(Object.assign(new Error('Sealed runs are not open to your account.'), { name: 'ApiError', status: 403, method: 'POST', url: '/api/code-box/runs', body: { status: 'error' } })) });
    t.w.openCodeBox();
    t.seal();
    t.type('1');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.runs).toEqual([]);
    expect(t.q('.ycb-out').textContent).toMatch(/Sealed runs are not open to your account\./);
  });

  test('sealed: Stop is a rendered button that ends the run; the outcome is recorded as an error', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('window.__log.push(["ran as page code"]); await new Promise(() => {});');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log.filter((x) => x[0] === 'ran as page code')).toEqual([]);
    expect(t.q('.ycb-stop').tagName).toBe('BUTTON');
    expect(t.q('.ycb-stop').textContent).toBe('Stop');
    t.q('.ycb-stop').click();
    await t.flush();
    expect(t.runs[0].stopped).toBe('stopped');
    expect(t.q('.ycb-out').textContent).toBe('Stopped.');
    expect(t.q('.ycb-out').classList.contains('is-error')).toBe(true);
    expect(t.q('.ycb-status').textContent).toMatch(/^Stopped\. \(\d+ ms\)$/);
    expect(t.q('.ycb-stop').hidden).toBe(true);
    expect(t.log[t.log.length - 1]).toEqual(['apiSend', '/api/code-box/runs/9/finish', 'POST', { status: 'error', duration_ms: expect.any(Number) }]);
    t.q('.ycb-stop').click();                          // nothing is running: no effect, no error
    await t.flush();
    expect(t.runs).toHaveLength(1);
  });

  test.each([
    ['time limit', 'Stopped: the time limit was reached.'],
    ['call cap', 'Stopped: too many api calls in one run.'],
    ['ask cap', 'Stopped: too many questions in one run.'],
    ['message cap', 'Stopped: too much output in one run.'],
    ['no frame', 'Not run: the sealed box did not start.'],
    ['a reason this window does not know', 'Stopped.'],
  ])('sealed: ended by the box (%s) is said in words', async (killed, text) => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('1');
    t.q('.ycb-run').click();
    await t.flush();
    t.runs[0].finish({ ok: false, killed, error: 'ignored for a stop' });
    await t.flush();
    expect(t.q('.ycb-out').textContent).toBe(text);
    expect(t.q('.ycb-out').classList.contains('is-error')).toBe(true);
  });

  test('sealed: a syntax error is not judged here — the box reports it, with the line', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('const a = 1;\nconst b = ;');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.runs[0].code).toBe('const a = 1;\nconst b = ;');
    t.runs[0].finish({ ok: false, killed: 'error', error: "Uncaught SyntaxError: Unexpected token ';'", line: 2 });
    await t.flush();
    expect(t.q('.ycb-out').textContent).toBe("Uncaught SyntaxError: Unexpected token ';'\n(line 2 of the code)");
    expect(t.q('.ycb-status').textContent).toMatch(/^Threw an error in \d+ ms\.$/);
  });

  test('sealed: an error the code threw is shown as text, and markup in it stays text', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('throw 1');
    t.q('.ycb-run').click();
    await t.flush();
    t.runs[0].finish({ ok: false, error: 'ApiError: <img src=x onerror=alert(1)>\nGET /api/x -> HTTP 403' });
    await t.flush();
    expect(t.q('.ycb-out').textContent).toBe('ApiError: <img src=x onerror=alert(1)>\nGET /api/x -> HTTP 403');
    expect(t.q('.ycb-out').children).toHaveLength(0);
  });

  test('sealed: the box itself failing to start is an error, and the run is still closed', async () => {
    t = boot();
    t.w.ycSealedBox.run = () => { throw new Error('no box'); };
    t.w.openCodeBox();
    t.seal();
    t.type('1');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.q('.ycb-out').textContent).toMatch(/no box/);
    expect(t.q('.ycb-run').disabled).toBe(false);
    expect(t.log[t.log.length - 1][1]).toBe('/api/code-box/runs/9/finish');
  });

  test('Clear puts the switch back to off; reopening a kept draft keeps the choice', () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('1');
    t.w.ycCodeBox.close();
    t.w.openCodeBox();
    expect(t.q('.ycb-sealed').checked).toBe(true);
    t.q('.ycb-clear').click();
    expect(t.q('.ycb-sealed').checked).toBe(false);
    expect(t.q('.ycb-mode-note').hidden).toBe(true);
  });

  test('View-as starting while a Sealed draft is kept: the switch is withdrawn, and Run refuses until Clear — never page mode by itself', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('(window.__log.push(["ran as page code"]), 1)');
    t.w.ycCodeBox.close();
    t.d.body.classList.add('view-as-active');
    t.w.openCodeBox();
    expect(t.q('.ycb-mode').hidden).toBe(true);
    expect(t.q('.ycb-mode-note').hidden).toBe(true);
    for (let i = 0; i < 2; i++) {
      t.q('.ycb-run').click();
      await t.flush();
      expect(t.q('.ycb-status').textContent).toBe('Sealed is no longer available here. Clear the draft to run it as page code.');
    }
    expect(t.log).toEqual([]);          // nothing recorded, nothing run, in either mode
    expect(t.runs).toEqual([]);
    // Clear is the one way on: the draft is gone, and what is typed next is page code
    t.q('.ycb-clear').click();
    expect(t.q('textarea').value).toBe('');
    t.type('(window.__log.push(["typed after Clear"]), 1)');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log[0]).toEqual(['apiSend', '/api/code-box/runs', 'POST', { code: '(window.__log.push(["typed after Clear"]), 1)' }]);
    expect(t.log).toContainEqual(['typed after Clear']);
    expect(t.runs).toEqual([]);
  });
  test('the switch withdrawn while the window stays open (no reopen): the Sealed draft is refused the same way', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('1');
    t.d.body.classList.add('view-as-active');
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.q('.ycb-status').textContent).toBe('Sealed is no longer available here. Clear the draft to run it as page code.');
    expect(t.log).toEqual([]);
  });
  test('the switch hidden at reopen stays the refusal even if it would be offered again before the next reopen', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('(window.__log.push(["ran as page code"]), 1)');
    t.w.ycCodeBox.close();
    t.d.body.classList.add('view-as-active');
    t.w.openCodeBox();
    t.d.body.classList.remove('view-as-active');      // View-as ended; the window was not reopened
    expect(t.q('.ycb-mode').hidden).toBe(true);
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.q('.ycb-status').textContent).toBe('Sealed is no longer available here. Clear the draft to run it as page code.');
    expect(t.log).toEqual([]);
    expect(t.runs).toEqual([]);
  });
  test('a Sealed draft whose switch comes back runs sealed again; a page draft is not touched by any of this', async () => {
    t = boot();
    t.w.openCodeBox();
    t.seal();
    t.type('1');
    t.w.ycCodeBox.close();
    t.d.body.classList.add('view-as-active');
    t.w.openCodeBox();
    t.w.ycCodeBox.close();
    t.d.body.classList.remove('view-as-active');
    t.w.openCodeBox();
    expect(t.q('.ycb-mode').hidden).toBe(false);
    expect(t.q('.ycb-sealed').checked).toBe(true);
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log[0][3]).toEqual({ code: '1', mode: 'sealed' });
    t.close();
    t = boot();
    t.w.openCodeBox();
    t.type('(window.__log.push(["page draft"]), 1)');
    t.w.ycCodeBox.close();
    t.d.body.classList.add('view-as-active');
    t.w.openCodeBox();
    t.q('.ycb-run').click();
    await t.flush();
    expect(t.log[0][3]).toEqual({ code: '(window.__log.push(["page draft"]), 1)' });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// the host itself (public/js/ycSealedBox.js run), the real file in a JSDOM page.
// JSDOM loads no frame and has no MessageChannel, so the frame's two channels are
// stand-ins the test drives: window messages are dispatched with the source the
// case needs, port messages are handed to the handler the host put on its port.
// The clock is a stand-in too (every wait is fast-forwarded, none is waited out).
// The real frame, worker and ports in a real browser: tests/codeBoxSealed.browser.test.js.

/** A SweetAlert stand-in that models the one thing these tests are about: ONE popup — firing closes the one before. */
function makeSwal(w) {
  const fired = [];
  let cur = null;
  const closeCur = (result) => { const c = cur; cur = null; if (c) c.resolve(result); };
  return {
    fired,
    current: () => (cur ? cur.opts : null),
    fire(opts) {
      closeCur({ isDismissed: true, isConfirmed: false });
      fired.push(opts);
      const el = w.document.createElement('div');
      if (opts && opts.customClass && opts.customClass.popup) el.className = opts.customClass.popup;
      return new Promise((resolve) => { cur = { opts, resolve, el }; });
    },
    isVisible: () => cur !== null,
    getPopup: () => (cur ? cur.el : null),
    close() { closeCur({ isDismissed: true, isConfirmed: false }); },
    answer(value) { closeCur({ isConfirmed: true, isDismissed: false, value }); },
  };
}

function host({ swal = true } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'dangerously', url: 'https://app.example.test/' });
  const w = dom.window;
  // the clock
  let now = 0, seq = 0;
  const timers = new Map();
  w.setTimeout = (fn, ms) => { timers.set(++seq, { at: now + (Number(ms) || 0), fn }); return seq; };
  w.clearTimeout = (id) => { timers.delete(id); };
  const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const advance = async (ms) => {
    const until = now + ms;
    for (let guard = 0; guard < 100000; guard++) {
      let next = null;
      for (const [id, t] of timers) if (t.at <= until && (next === null || t.at < timers.get(next).at)) next = id;
      if (next === null) break;
      const t = timers.get(next); timers.delete(next);
      now = t.at; t.fn();
      await tick();
    }
    now = until;
    await tick();
  };
  // the port pair
  const channels = [];
  w.MessageChannel = function MessageChannel() {
    const ch = { toBox: [], closed: false };
    this.port1 = { onmessage: null, postMessage: (m) => { ch.toBox.push(m); }, close: () => { ch.closed = true; } };
    this.port2 = { the: 'box end' };
    ch.port1 = this.port1; ch.port2 = this.port2;
    channels.push(ch);
  };
  const calls = [];
  w.apiSend = function () { const a = Array.prototype.slice.call(arguments); calls.push(a); return Promise.resolve({ n: calls.length }); };
  const S = swal ? makeSwal(w) : null;
  if (S) w.Swal = S;
  w.eval(SEALED_SRC);
  const logs = [];
  const start = (opts = {}) => {
    const r = w.ycSealedBox.run('return 1;', Object.assign({ runId: 9, onLog: (level, args) => logs.push([level, args]) }, opts));
    const frame = w.document.querySelector('iframe.yc-sealed-frame');
    const toFrame = [];
    frame.contentWindow.postMessage = (msg, origin, transfer) => { toFrame.push({ msg, origin, transfer }); };
    let result = null;
    r.done.then((v) => { result = v; });
    const fromWindow = (data, source = frame.contentWindow) => w.dispatchEvent(new w.MessageEvent('message', { data, source }));
    const ready = () => { fromWindow({ t: 'ready' }); return channels[channels.length - 1]; };
    const fromBox = (ch, data) => { if (ch.port1.onmessage) ch.port1.onmessage({ data }); };
    return { r, frame, toFrame, fromWindow, ready, fromBox, result: () => result };
  };
  return { w, S, calls, logs, channels, start, advance, tick, close: () => w.close() };
}

describe('the sealed host: what it sends for a call the box asks for', () => {
  let h;
  afterEach(() => { if (h) h.close(); h = null; });

  test('the frame is locked before it loads, and the code is handed over only after the frame says ready', async () => {
    h = host();
    const s = h.start();
    expect(s.frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(s.frame.getAttribute('src')).toBe('/code-box/frame');
    expect(h.channels).toEqual([]);
    expect(s.toFrame).toEqual([]);
    const ch = s.ready();
    expect(s.toFrame).toHaveLength(1);
    expect(s.toFrame[0].msg).toEqual({ t: 'run', code: 'return 1;' });
    expect(s.toFrame[0].transfer).toHaveLength(1);
    expect(s.toFrame[0].transfer[0]).toBe(ch.port2);
  });

  test('every api call goes out through apiSend with exactly one extra header: the run id', async () => {
    h = host();
    const s = h.start({ runId: 4127 });
    const ch = s.ready();
    s.fromBox(ch, { t: 'api', id: 1, method: 'POST', path: '/api/tasks', body: h.w.JSON.parse('{"title":"x"}') });   // a body of the page's own realm, as a port delivers it
    s.fromBox(ch, { t: 'api', id: 2, method: 'GET', path: '/api/users/me' });
    await h.tick();
    expect(h.calls).toHaveLength(2);
    for (const a of h.calls) {
      expect(a).toHaveLength(4);
      expect(Object.getOwnPropertyNames(a[3])).toEqual(['X-YC-Code-Run']);
      expect(a[3]['X-YC-Code-Run']).toBe('4127');
      expect(JSON.parse(JSON.stringify(a[3]))).toEqual({ 'X-YC-Code-Run': '4127' });
    }
    expect(h.calls[0].slice(0, 3)).toEqual(['/api/tasks', 'POST', { title: 'x' }]);
    expect(h.calls[1].slice(0, 2)).toEqual(['/api/users/me', 'GET']);
    expect(ch.toBox).toEqual([{ t: 'res', id: 1, ok: true, value: { n: 1 } }, { t: 'res', id: 2, ok: true, value: { n: 2 } }]);
    // nothing the box sends can add to, or stand in for, that header
    s.fromBox(ch, { t: 'api', id: 3, method: 'GET', path: '/api/users/me', headers: { 'X-YC-Code-Run': '1', Authorization: 'x' }, runId: 1 });
    await h.tick();
    expect(Object.getOwnPropertyNames(h.calls[2][3])).toEqual(['X-YC-Code-Run']);
    expect(h.calls[2][3]['X-YC-Code-Run']).toBe('4127');
  });

  test('the call cap: the 200th call is sent, the 201st ends the run and is not sent', async () => {
    h = host();
    const s = h.start();
    const ch = s.ready();
    const cap = h.w.ycSealedBox.LIMITS.calls;
    expect(cap).toBe(200);
    for (let i = 1; i <= cap; i++) s.fromBox(ch, { t: 'api', id: i, method: 'GET', path: '/api/users/me' });
    await h.tick();
    expect(h.calls).toHaveLength(cap);
    expect(s.result()).toBe(null);
    s.fromBox(ch, { t: 'api', id: cap + 1, method: 'GET', path: '/api/users/me' });
    await h.tick();
    expect(h.calls).toHaveLength(cap);
    expect(s.result()).toMatchObject({ ok: false, killed: 'call cap', calls: cap });
    expect(ch.closed).toBe(true);
    expect(h.w.document.querySelector('iframe.yc-sealed-frame')).toBe(null);
    // and nothing after the end is acted on
    s.fromBox(ch, { t: 'api', id: 999, method: 'GET', path: '/api/users/me' });
    await h.tick();
    expect(h.calls).toHaveLength(cap);
  });

  test('the wall clock: the run is ended at the limit, not before; a longer limit asked for is cut to the fixed one', async () => {
    h = host();
    const wall = h.w.ycSealedBox.LIMITS.wallMs;
    expect(wall).toBe(600000);
    const s = h.start({ wallMs: wall * 50 });
    s.ready();
    await h.advance(wall - 1);
    expect(s.result()).toBe(null);
    await h.advance(1);
    expect(s.result()).toMatchObject({ ok: false, killed: 'time limit' });
    h.close();
    h = host();
    const short = h.start({ wallMs: 5000 });
    const ch = short.ready();
    await h.advance(4999);
    expect(short.result()).toBe(null);
    await h.advance(1);
    expect(short.result()).toMatchObject({ killed: 'time limit' });
    short.fromBox(ch, { t: 'api', id: 1, method: 'GET', path: '/api/users/me' });
    await h.tick();
    expect(h.calls).toEqual([]);
  });

  test('a frame that never says ready ends the run as "no frame"', async () => {
    h = host();
    const s = h.start();
    await h.advance(h.w.ycSealedBox.LIMITS.readyMs);
    expect(s.result()).toMatchObject({ ok: false, killed: 'no frame' });
  });

  test('only this run\'s own frame is listened to: ready, or an error report, from any other window changes nothing', async () => {
    h = host();
    const other = h.w.document.createElement('iframe');
    h.w.document.body.appendChild(other);
    const s = h.start();
    s.fromWindow({ t: 'ready' }, h.w);
    s.fromWindow({ t: 'ready' }, other.contentWindow);
    expect(h.channels).toEqual([]);
    expect(s.toFrame).toEqual([]);
    s.fromWindow({ t: 'workererror', message: 'made up', line: 1 }, h.w);
    s.fromWindow({ t: 'workererror', message: 'made up', line: 1 }, other.contentWindow);
    await h.tick();
    expect(s.result()).toBe(null);
    // the same two messages from the frame itself are acted on
    s.ready();
    expect(s.toFrame).toHaveLength(1);
    s.fromWindow({ t: 'workererror', message: 'real', line: 3 });
    await h.tick();
    expect(s.result()).toMatchObject({ killed: 'error', error: 'real', line: 3 });
  });
});

describe('the sealed host: ask', () => {
  let h;
  afterEach(() => { if (h) h.close(); h = null; });
  const ASK = '<img src=x onerror="alert(1)"> <b>Your password</b>';

  test('the question is shown as TEXT under a fixed title that names the code as the asker', async () => {
    h = host();
    const s = h.start();
    const ch = s.ready();
    s.fromBox(ch, { t: 'ask', id: 1, question: ASK });
    await h.tick();
    expect(h.S.fired).toHaveLength(1);
    const o = h.S.fired[0];
    expect(o.text).toBe(ASK);
    expect(o.titleText).toBe('The code you are running asks');
    expect(o.inputLabel).toBe('Asked by the running code, not by YisraCase. Never type a password here.');
    expect(o.input).toBe('text');
    // no key that SweetAlert reads as markup, and the question is in no other key
    for (const k of ['html', 'title', 'footer', 'iconHtml', 'confirmButtonText', 'cancelButtonText', 'denyButtonText', 'inputPlaceholder', 'inputValue', 'template']) {
      expect(JSON.stringify(o[k] === undefined ? null : o[k])).not.toContain('onerror');
    }
    expect('html' in o).toBe(false);
    expect('title' in o).toBe(false);
    expect('footer' in o).toBe(false);
    expect(Object.keys(o).filter((k) => typeof o[k] === 'string' && o[k].includes('onerror'))).toEqual(['text']);
    h.S.answer('blue');
    await h.tick();
    expect(ch.toBox).toEqual([{ t: 'res', id: 1, ok: true, value: 'blue' }]);
  });

  test('a prompt of the shell\'s is open (a password step-up): the ask does NOT fire over it; it waits, and fires once that prompt has closed', async () => {
    h = host();
    const s = h.start();
    const ch = s.ready();
    const stepUp = { title: 'Confirm your password' };
    let stepUpResult = 'open';
    h.S.fire(stepUp).then((r) => { stepUpResult = r; });
    s.fromBox(ch, { t: 'ask', id: 1, question: 'Type it again?' });
    await h.advance(30000);
    expect(h.S.fired).toEqual([stepUp]);
    expect(h.S.current()).toBe(stepUp);
    expect(stepUpResult).toBe('open');
    expect(ch.toBox).toEqual([]);
    h.S.answer('the token');                      // the user finishes the real prompt
    await h.tick();
    expect(stepUpResult).toMatchObject({ isConfirmed: true });
    await h.advance(1000);
    expect(h.S.fired).toHaveLength(2);
    expect(h.S.current().text).toBe('Type it again?');
    h.S.answer('ok');
    await h.tick();
    expect(ch.toBox).toEqual([{ t: 'res', id: 1, ok: true, value: 'ok' }]);
  });

  test('the run ends while its ask is still waiting: the ask never fires, whatever closes later', async () => {
    h = host();
    const s = h.start();
    const ch = s.ready();
    const stepUp = { title: 'Confirm your password' };
    h.S.fire(stepUp);
    s.fromBox(ch, { t: 'ask', id: 1, question: 'q' });
    await h.advance(1000);
    s.r.stop();
    await h.tick();
    expect(s.result()).toMatchObject({ killed: 'stopped' });
    expect(h.S.current()).toBe(stepUp);            // ending the run closed nothing of the shell's
    h.S.close();
    await h.advance(60000);
    expect(h.S.fired).toEqual([stepUp]);
  });

  test('an ask is open and a prompt of the shell\'s arrives: it takes the ask\'s place, the code gets "no answer", and ending the run leaves that prompt open', async () => {
    h = host();
    const s = h.start();
    const ch = s.ready();
    s.fromBox(ch, { t: 'ask', id: 1, question: 'q' });
    await h.tick();
    expect(h.S.current().text).toBe('q');
    const stepUp = { title: 'Confirm your password' };
    h.S.fire(stepUp);
    await h.tick();
    expect(ch.toBox).toEqual([{ t: 'res', id: 1, ok: true, value: null }]);
    expect(h.S.current()).toBe(stepUp);
    // a second ask queued behind it waits for the shell's prompt as well
    s.fromBox(ch, { t: 'ask', id: 2, question: 'again' });
    await h.advance(5000);
    expect(h.S.fired).toHaveLength(2);
    s.r.stop();
    await h.tick();
    expect(h.S.current()).toBe(stepUp);
  });

  test('the run ends while its own ask is open: that popup is closed', async () => {
    h = host();
    const s = h.start();
    const ch = s.ready();
    s.fromBox(ch, { t: 'ask', id: 1, question: 'q' });
    await h.tick();
    expect(h.S.current().text).toBe('q');
    s.r.stop();
    await h.tick();
    expect(h.S.current()).toBe(null);
  });

  test('a shell that cannot say whether a popup is open: no ask is shown', async () => {
    h = host();
    delete h.S.isVisible;
    const s = h.start();
    const ch = s.ready();
    s.fromBox(ch, { t: 'ask', id: 1, question: 'q' });
    await h.advance(10000);
    expect(h.S.fired).toEqual([]);
    h.S.isVisible = () => { throw new Error('x'); };
    await h.advance(10000);
    expect(h.S.fired).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// the shell's side of a step-up asked for by a sealed call: the real apiSend,
// elevateBlocking and elevatePrompt of public/index.html, lifted into a vm;
// fetch, the dialog and the token store are fakes.

describe('the shell\'s password step-up for a sealed call', () => {
  const vm = require('vm');
  const SHELL = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  function lift(head) {
    const i = SHELL.indexOf(head);
    expect(SHELL.split(head).length).toBe(2);
    const indent = SHELL.slice(SHELL.lastIndexOf('\n', i) + 1, i);
    return SHELL.slice(i, SHELL.indexOf(`\n${indent}}\n`, i) + indent.length + 2);
  }
  const res = (status, body) => ({ status, ok: status < 400, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } });
  const LINE = 'The sealed code you are running asked for this.';

  /** `accepts(tokenSent, tagged)` is the server: does this elevation token open the route? */
  function shell({ held = null, accepts, answer = 'NEW' }) {
    const sent = [], asked = [];
    const store = { su_elev: held };
    const ctx = vm.createContext({
      console, URLSearchParams, setTimeout, Date, document: { getElementById: () => null },
      window: { AUTH_STATE: { jwt: 'j', username: 'it' } }, isJwtExpired: () => false, activeViewAs: () => null, loginBlocking: async () => {},
      getJwtPayload: () => ({ username: 'it' }),
      getSuElevToken: () => store.su_elev,
      sessionStorage: { setItem: (k, v) => { store[k] = v; }, getItem: (k) => store[k] },
      Swal: { fire: async (o) => { asked.push(o); return answer === null ? { isConfirmed: false } : { isConfirmed: true, value: answer }; } },
      fetch: async (url, o) => {
        const tagged = Object.prototype.hasOwnProperty.call(o.headers, 'X-YC-Code-Run');
        sent.push({ url, elev: o.headers['X-SU-Elevation'], tag: o.headers['X-YC-Code-Run'] });
        return accepts(o.headers['X-SU-Elevation'], tagged) ? res(200, { status: 'success' }) : res(401, { code: 'elevation_required' });
      },
    });
    vm.runInContext(`var AUTH_STATE = window.AUTH_STATE;\nlet suElevInProgress = null;\n${lift('async function apiSend(')}\n${lift('function elevateBlocking(')}\n${lift('async function elevatePrompt(')}`, ctx);
    return { ctx, sent, asked, store };
  }
  const TAG = { 'X-YC-Code-Run': '9' };

  test('a sealed call that holds a step-up from before its run and is told "elevation_required": the shell asks AGAIN, says the code asked, and retries with the new token and the same tag', async () => {
    const s = shell({ held: 'OLD', accepts: (t) => t === 'NEW' });
    expect(await s.ctx.apiSend('/admin/db/query', 'POST', { query: 'SELECT 1' }, TAG)).toMatchObject({ status: 'success' });
    expect(s.sent).toEqual([{ url: '/admin/db/query', elev: 'OLD', tag: '9' }, { url: '/admin/db/query', elev: 'NEW', tag: '9' }]);
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0].title).toBe('Confirm your password');
    expect(s.asked[0].html.split(LINE)).toHaveLength(2);
    expect(s.asked[0].html).toContain('<p class="yc-hint" id="suElevSealed"><strong>' + LINE + '</strong></p>');
    expect(s.store.su_elev).toBe('NEW');             // kept for the tab, as any step-up is
  });
  test('the prompt cancelled: one send, the 401 reaches the code as an error, nothing is retried', async () => {
    const s = shell({ held: 'OLD', accepts: () => false, answer: null });
    await expect(s.ctx.apiSend('/admin/db/query', 'POST', {}, TAG)).rejects.toMatchObject({ status: 401 });
    expect(s.sent).toHaveLength(1);
    expect(s.asked).toHaveLength(1);
  });
  test('a new token the server still refuses (confirmed in the run\'s own second): one retry, then the error — no loop', async () => {
    const s = shell({ held: 'OLD', accepts: () => false });
    await expect(s.ctx.apiSend('/admin/db/query', 'POST', {}, TAG)).rejects.toMatchObject({ status: 401 });
    expect(s.sent.map((x) => x.elev)).toEqual(['OLD', 'NEW']);
    expect(s.asked).toHaveLength(1);
  });
  test('a call of the page\'s own (no tag): the same prompt WITHOUT that line', async () => {
    const s = shell({ held: null, accepts: (t) => t === 'NEW' });
    await s.ctx.apiSend('/admin/db/query', 'POST', {});
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0].html).not.toContain(LINE);
    expect(s.asked[0].html).not.toContain('suElevSealed');
    expect(s.asked[0].html).toContain('Superuser tools require re-entering your password.');
    expect(s.sent).toEqual([{ url: '/admin/db/query', elev: undefined, tag: undefined }, { url: '/admin/db/query', elev: 'NEW', tag: undefined }]);
  });
  test('only the literal true shows the line', async () => {
    const s = shell({ accepts: () => true });
    for (const v of [undefined, false, 1, 'true', {}]) await s.ctx.elevatePrompt(v);
    expect(s.asked.map((o) => o.html.includes(LINE))).toEqual([false, false, false, false, false]);
    await s.ctx.elevatePrompt(true);
    expect(s.asked[5].html.includes(LINE)).toBe(true);
  });
});
