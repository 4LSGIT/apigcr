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
      if (/^SELECT user_auth, roles, user_type FROM users WHERE user = \? LIMIT 1$/.test(s)) {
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
    expect(JSON.parse(JSON.stringify(w.ycSealedBox.LIMITS))).toEqual({ calls: 200, asks: 5, messages: 3000, confirms: 20, path: 2000, body: 1000000,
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
  // The frame of the run started last (by start() below, or by a page's own Run button), and its two channels.
  const attach = () => {
    const frames = w.document.querySelectorAll('iframe.yc-sealed-frame');
    const frame = frames[frames.length - 1];      // this run's: the one just added
    const toFrame = [];
    frame.contentWindow.postMessage = (msg, origin, transfer) => { toFrame.push({ msg, origin, transfer }); };
    const fromWindow = (data, source = frame.contentWindow) => w.dispatchEvent(new w.MessageEvent('message', { data, source }));
    const ready = () => { fromWindow({ t: 'ready' }); return channels[channels.length - 1]; };
    const fromBox = (ch, data) => { if (ch.port1.onmessage) ch.port1.onmessage({ data }); };
    return { frame, toFrame, fromWindow, ready, fromBox };
  };
  const start = (opts = {}) => {
    const r = w.ycSealedBox.run('return 1;', Object.assign({ runId: 9, onLog: (level, args) => logs.push([level, args]) }, opts));
    let result = null;
    r.done.then((v) => { result = v; });
    return Object.assign({ r, result: () => result }, attach());
  };
  return { w, S, calls, logs, channels, start, attach, advance, tick, now: () => now, close: () => w.close() };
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

// ─────────────────────────────────────────────────────────────────────────
// the sealed host: a call that reaches outside is confirmed by the person (S2c)
// ─────────────────────────────────────────────────────────────────────────
// The server's side of this is tests/codeRunConfirm.test.js (+ the .mysql
// twin). Here the server is a stand-in that answers as lib/codeRunGate.js
// does, and the subject is the host: what it shows, what counts as a yes, what
// it sends afterwards, and that nothing the box says can stand in for any of it.

describe('the sealed host: confirming a call that reaches outside', () => {
  const nodeCrypto = require('crypto');
  const HIDDEN_SRC = fs.readFileSync(path.join(ROOT, 'public/js/ycHiddenText.js'), 'utf8');
  const VIEW_SRC = fs.readFileSync(path.join(ROOT, 'public/js/ycSnippetView.js'), 'utf8');
  const sha = (s) => nodeCrypto.createHash('sha256').update(s, 'utf8').digest('hex');
  const RUN = 'X-YC-Code-Run', CONFIRM = 'X-YC-Code-Confirm';
  const need = (label = 'send an email', code = 'code_run_confirm_required') => Object.assign(new Error('This call needs your confirmation. It is sent only after you confirm it.'),
    { status: 428, body: { error: 'This call needs your confirmation. It is sent only after you confirm it.', code, label } });
  let h;
  afterEach(() => { if (h) h.close(); h = null; });

  /** host() + the shared hidden-text module, Web Crypto, a clock Date.now follows, and a programmable server. */
  function confirmHost({ hidden = true, digest = true, outside = (p) => /^\/api\/mail\/send/.test(p), label = 'send an email', onSend, onMint, other } = {}) {
    const x = host();
    if (hidden) x.w.eval(HIDDEN_SRC);
    if (digest) {
      Object.defineProperty(x.w, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
      x.w.TextEncoder = TextEncoder;
    }
    x.w.Date.now = x.now;
    x.sent = [];            // every apiSend, in order: [path, method, body, headers?]
    x.mints = () => x.sent.filter((a) => /\/confirm$/.test(a[0]));
    x.confirmed = () => x.sent.filter((a) => a[3] && CONFIRM in a[3]);
    let n = 0;
    x.w.apiSend = function () {
      const a = Array.prototype.slice.call(arguments);
      x.sent.push(a);
      const [p, , , headers] = a;
      if (/^\/api\/code-box\/runs\/\d+\/confirm$/.test(p)) return onMint ? onMint(a, x.mints().length) : Promise.resolve({ status: 'success', token: 'tok-' + (++n), expires_in_s: 120 });
      if (headers && CONFIRM in headers) return onSend ? onSend(a, x.confirmed().length) : Promise.resolve({ status: 'success', delivered: true });
      if (outside(p)) return Promise.reject(need(typeof label === 'function' ? label(p) : label));
      const o = other ? other(a) : undefined;      // the routes of a page around the box (the run opened, the run finished)
      return o === undefined ? Promise.resolve({ plain: true }) : o;
    };
    x.dialog = () => x.w.document.getElementById('ycSealedConfirm');
    x.el = (sel) => x.dialog().querySelector(sel);
    // Real turns of the event loop (the digest is not a microtask: it finishes on a worker thread, which on a
    // loaded machine can take longer than any fixed number of turns — a CI run failed on 300). Bounded by the
    // real clock instead: three seconds, read from hrtime, which no fake timer moves.
    x.until = async (cond, what = 'the condition') => {
      const end = process.hrtime.bigint() + 3000000000n;
      while (!cond() && process.hrtime.bigint() < end) { await new Promise((r) => setImmediate(r)); await x.tick(); }
      if (!cond()) throw new Error(what + ' never came');
    };
    x.shown = () => x.until(() => !!x.dialog(), 'the confirmation');
    x.arm = () => x.advance(x.w.ycSealedBox.ARM_MS);
    x.key = (target, key, extra = {}) => { const e = new x.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }); target.dispatchEvent(e); return e; };
    return x;
  }
  const MAIL = { to: 'someone@example.test', subject: 'Hello', body: 'Made up.' };
  const ask = (s, ch, id, body = MAIL, p = '/api/mail/send', method = 'POST') => s.fromBox(ch, { t: 'api', id, method, path: p, body: body === null ? undefined : h.w.JSON.parse(JSON.stringify(body)) });
  const replies = (ch) => ch.toBox.filter((m) => m.t === 'res');

  test('one definition of "hidden character": the snippet view and the sealed host both use the shared module and hold no list of their own', () => {
    for (const src of [SEALED_SRC, VIEW_SRC]) {
      expect(src).toContain('window.ycHiddenText');
      expect(src).not.toMatch(/\\u202[a-e]|\\u200[b-f]|\\ufeff/i);
      expect(src).not.toMatch(/codePointAt/);
    }
    expect(HIDDEN_SRC).toMatch(/\\u2028-\\u202f/);
    const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    const at = (name) => html.indexOf(`<script src="/js/${name}"></script>`);
    expect(at('ycHiddenText.js')).toBeGreaterThan(-1);
    expect(at('ycHiddenText.js')).toBeLessThan(at('ycSealedBox.js'));
    expect(html.split('/js/ycHiddenText.js').length).toBe(2);
  });

  test('the 428 opens ONE dialog that says what the server said, shows the request as text, and has sent nothing', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    const T = h.w.ycSealedBox._confirmText;
    const box = h.el('.ysc-box');
    expect([box.getAttribute('role'), box.getAttribute('aria-modal')]).toEqual(['alertdialog', 'true']);
    expect(h.el('h2').textContent).toBe('The code you are running needs your OK before it does this');
    expect(h.el('.ysc-what').textContent).toBe('It asks to send an email.');
    expect(h.el('.ysc-how').textContent).toBe('Nothing has been sent, and the code is waiting for your answer. Below is the request it will send if you agree. Read it before you choose.');
    expect(h.el('.ysc-req').textContent).toBe('POST /api/mail/send');
    expect(h.el('pre.ysc-content').textContent).toBe(JSON.stringify(MAIL, null, 2));
    expect(h.el('.ysc-warn').hidden).toBe(true);
    expect(h.el('.ysc-note').textContent).toBe('Asked by the running code, not by YisraCase. Confirmation 1 of at most 20 in this run.');
    expect(Array.from(h.dialog().querySelectorAll('button')).map((b) => [b.textContent, b.type, b.disabled])).toEqual([['Don\u2019t send', 'button', false], ['Send it', 'button', true]]);
    expect([T.no, T.yes]).toEqual(['Don\u2019t send', 'Send it']);
    // the default focus is the refusal
    expect(h.w.document.activeElement).toBe(h.el('.ysc-no'));
    // nothing went out but the one refused attempt; no "allow all" control exists
    expect(h.sent).toHaveLength(1);
    expect(Object.keys(h.sent[0][3])).toEqual([RUN]);
    expect(h.dialog().querySelectorAll('input, select, textarea, a, form').length).toBe(0);
    expect(replies(ch)).toEqual([]);
    expect(h.w.document.querySelectorAll('#ycSealedConfirm').length).toBe(1);
  });

  test('everything from the code and the server is TEXT: markup makes no element, wherever it is put', async () => {
    const evil = '<img src=x onerror="window.__pwn=1"><b>bold</b><script>window.__pwn=2</script>';
    h = confirmHost({ outside: () => true, label: evil });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, { html: evil, [evil]: 1 }, '/api/mail/send?x=' + encodeURIComponent(evil) + '&y=<b>');
    await h.shown();
    const count = h.dialog().querySelectorAll('*').length;
    expect(h.dialog().querySelectorAll('img, b, script, i, a, iframe').length).toBe(0);
    expect(h.el('.ysc-what').textContent).toBe(`It asks to ${evil}.`);
    expect(h.el('pre.ysc-content').textContent).toContain(evil.replace(/"/g, '\\"'));
    expect(h.el('.ysc-req').textContent).toContain('&y=<b>');
    expect(h.w.__pwn).toBeUndefined();
    h.el('.ysc-no').click();
    await h.until(() => !h.dialog());
    // a plain request with two parameters draws exactly as many elements
    ask(s, ch, 2, MAIL, '/api/mail/send?x=1&y=2');
    await h.shown();
    expect(h.dialog().querySelectorAll('*').length).toBe(count);
  });

  test('hidden and direction-changing characters are pointed out, by the same function the snippet view uses', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    const body = { to: 'someone@example.test', subject: 'Invoice\u202Efdp.exe', body: 'a\u200Bb\u00A0c' };
    ask(s, ch, 1, body, '/api/mail/send?x=\u2066y');
    await h.shown();
    const HT = h.w.ycHiddenText;
    const pretty = JSON.stringify(body, null, 2);
    expect(h.el('pre.ysc-content').textContent).toBe(HT.scan(pretty, '\n').text);
    expect(h.el('pre.ysc-content').textContent).toContain('Invoice\u27e8U+202E\u27e9fdp.exe');
    expect(h.el('pre.ysc-content').textContent).toContain('a\u27e8U+200B\u27e9b\u27e8U+00A0\u27e9c');
    expect(h.el('pre.ysc-content').textContent).not.toMatch(/[\u202e\u200b\u00a0]/);
    expect(h.el('.ysc-req').textContent).toBe('POST /api/mail/send?x=\u27e8U+2066\u27e9y');
    expect(h.el('.ysc-warn').hidden).toBe(false);
    expect(h.el('.ysc-warn').textContent).toBe('This request contains 4 hidden, direction-changing or unusual-space character(s). They are shown here as \u27e8U+\u2026\u27e9; treat a request that hides characters as suspect.');
    // and what is SENT, on yes, is the request as the code wrote it — marks are for the eye only
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.confirmed().length === 1);
    expect(h.confirmed()[0].slice(0, 3)).toEqual(['/api/mail/send?x=\u2066y', 'POST', body]);
    expect(h.mints()[0][2]).toEqual({ method: 'POST', path: '/api/mail/send?x=\u2066y', body_sha256: sha(JSON.stringify(body)) });
  });

  test('"Don\'t send": the code\'s call is rejected with a 428 that says the person declined, nothing is minted or sent, and the run goes on', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toEqual({ t: 'res', id: 1, ok: false, error: 'You chose not to send this request.', status: 428,
      body: { code: 'code_run_declined', message: 'You chose not to send this request.' }, method: 'POST', path: '/api/mail/send' });
    expect(h.dialog()).toBeNull();
    expect(h.mints()).toEqual([]);
    expect(h.confirmed()).toEqual([]);
    // the run is alive: its next call is served
    expect(s.result()).toBeNull();
    s.fromBox(ch, { t: 'api', id: 2, method: 'GET', path: '/api/users/me' });
    await h.until(() => replies(ch).length === 2);
    expect(replies(ch)[1]).toEqual({ t: 'res', id: 2, ok: true, value: { plain: true } });
    s.fromBox(ch, { t: 'done', ok: true, value: 7 });
    await h.tick();
    expect(s.result()).toMatchObject({ ok: true, value: 7, killed: null });
  });

  test('"Send it": one confirmation is recorded by an UNTAGGED call, then the SAME text is sent once with the run tag and the token; the code never sees the token', async () => {
    h = confirmHost();
    const s = h.start({ runId: 4127 });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    expect(h.el('.ysc-yes').disabled).toBe(false);
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(h.sent).toHaveLength(3);
    // 1: the attempt, tagged, refused. 2: the mint — three arguments, so no header of the run's. 3: the confirmed sending.
    expect(h.sent[1]).toEqual(['/api/code-box/runs/4127/confirm', 'POST', { method: 'POST', path: '/api/mail/send', body_sha256: sha(JSON.stringify(MAIL)) }]);
    expect(h.sent[2].slice(0, 3)).toEqual(['/api/mail/send', 'POST', MAIL]);
    expect(JSON.stringify(h.sent[2][2])).toBe(JSON.stringify(MAIL));       // the text that was hashed is the text that goes
    expect(JSON.parse(JSON.stringify(h.sent[2][3]))).toEqual({ [RUN]: '4127', [CONFIRM]: 'tok-1' });
    expect(replies(ch)).toEqual([{ t: 'res', id: 1, ok: true, value: { status: 'success', delivered: true } }]);
    expect(JSON.stringify(ch.toBox)).not.toContain('tok-1');
    expect(JSON.stringify(h.logs)).not.toContain('tok-1');
    expect(h.dialog()).toBeNull();
  });

  test('a GET that carries values: they are shown and confirmed as the address they become, and no content is sent', async () => {
    h = confirmHost({ outside: (p) => /^\/process-jobs/.test(p), label: 'run the queued jobs now, which can send messages' });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, { limit: 5, why: 'a b' }, '/process-jobs', 'GET');
    await h.shown();
    expect(h.el('.ysc-req').textContent).toBe('GET /process-jobs?limit=5&why=a+b');
    expect(h.el('pre.ysc-content').textContent).toBe('(no content)');
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(h.mints()[0][2]).toEqual({ method: 'GET', path: '/process-jobs?limit=5&why=a+b', body_sha256: sha('') });
    expect(h.confirmed()[0].slice(0, 3)).toEqual(['/process-jobs?limit=5&why=a+b', 'GET', null]);
  });

  test('what counts as yes: only a click on "Send it" once it is armed — never Enter, never a key behind the dialog, never the backdrop', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    const other = h.w.document.createElement('input');
    h.w.document.body.appendChild(other);
    ask(s, ch, 1);
    await h.shown();
    const yes = h.el('.ysc-yes'), no = h.el('.ysc-no');
    // not armed yet: the button is disabled, and a click that reaches it anyway is not a yes
    yes.click();
    yes.dispatchEvent(new h.w.MouseEvent('click', { bubbles: true }));
    await h.advance(h.w.ycSealedBox.ARM_MS - 1);
    expect(yes.disabled).toBe(true);
    await h.advance(1);
    expect(yes.disabled).toBe(false);
    expect(h.w.ycSealedBox.ARM_MS).toBeGreaterThanOrEqual(1000);
    // Enter, with "Send it" focused and armed: cancelled, and nothing happens
    yes.focus();
    const e1 = h.key(yes, 'Enter');
    expect(e1.defaultPrevented).toBe(true);
    const e2 = h.key(h.el('pre.ysc-content'), 'Enter');
    expect(e2.defaultPrevented).toBe(true);
    // a key aimed behind the dialog is cancelled and the focus comes back to the refusal
    other.focus();
    const e3 = h.key(other, 'Enter');
    expect(e3.defaultPrevented).toBe(true);
    expect(h.w.document.activeElement).toBe(no);
    const e4 = h.key(other, ' ');
    expect(e4.defaultPrevented).toBe(true);
    // the backdrop
    h.el('.ysc-back').dispatchEvent(new h.w.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    h.el('.ysc-back').click();
    await h.until(() => true);
    await h.tick();
    expect(h.dialog()).not.toBeNull();
    expect(h.mints()).toEqual([]);
    expect(replies(ch)).toEqual([]);
    // Tab stays inside
    no.focus();
    h.key(no, 'Tab');
    expect(h.w.document.activeElement).toBe(yes);
    h.key(yes, 'Tab');
    expect(h.w.document.activeElement).toBe(h.el('pre.ysc-content'));
    // Escape is a no
    h.key(h.el('pre.ysc-content'), 'Escape');
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 428, body: { code: 'code_run_declined' } });
    expect(h.mints()).toEqual([]);
    // Enter on the focused refusal is a no too; Escape from behind the dialog as well
    ask(s, ch, 2);
    await h.shown();
    await h.arm();
    h.key(h.el('.ysc-no'), 'Enter');
    await h.until(() => replies(ch).length === 2);
    ask(s, ch, 3);
    await h.shown();
    other.focus();
    h.key(other, 'Escape');
    await h.until(() => replies(ch).length === 3);
    expect(replies(ch).map((r) => r.body.code)).toEqual(['code_run_declined', 'code_run_declined', 'code_run_declined']);
    expect(h.mints()).toEqual([]);
    expect(h.confirmed()).toEqual([]);
  });

  test('while a confirmation is open the code WAITS: what the box posts is held — not sent, not asked — and goes on afterwards in the order it came', async () => {
    h = confirmHost({ outside: (p) => /^\/api\/(one|two|five)$/.test(p), label: (p) => 'do ' + p });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/one');
    await h.shown();
    ask(s, ch, 2, MAIL, '/api/two');                                       // a second call that reaches outside
    s.fromBox(ch, { t: 'api', id: 6, method: 'POST', path: '/api/plain', body: { n: 1 } });   // an ordinary call
    s.fromBox(ch, { t: 'ask', id: 3, question: 'Which one?' });
    s.fromBox(ch, { t: 'api', id: 7, method: 'GET', path: '/api/read' });
    await h.advance(60000);                                                // however long the person reads
    expect(h.sent.map((a) => a[0])).toEqual(['/api/one']);                 // NOTHING else has gone out
    expect(replies(ch)).toEqual([]);
    expect(h.S.fired).toEqual([]);                                         // and the ask has not been put over the dialog
    expect(h.w.document.querySelectorAll('.yc-sealed-confirm').length).toBe(1);
    expect(h.el('.ysc-what').textContent).toBe('It asks to do /api/one.');
    h.el('.ysc-no').click();
    // answered: the held messages go on, in the order the box posted them
    await h.until(() => h.sent.length === 4);
    expect(h.sent.map((a) => a[0])).toEqual(['/api/one', '/api/two', '/api/plain', '/api/read']);
    await h.until(() => replies(ch).length === 3);
    expect(replies(ch).map((r) => [r.id, r.ok])).toEqual([[1, false], [6, true], [7, true]]);
    // the ask was posted before /api/two was answered 428, so it is next on screen; the second confirmation waits behind it
    await h.until(() => h.S.fired.length === 1, 'the ask');
    await h.advance(3000);
    expect(h.dialog()).toBeNull();
    h.S.answer('this one');
    await h.advance(300);
    await h.shown();
    expect(h.el('.ysc-what').textContent).toBe('It asks to do /api/two.');
    expect(h.el('.ysc-note').textContent).toContain('Confirmation 2 of at most 20');
    h.el('.ysc-no').click();
    await h.until(() => !h.dialog());
    // a prompt that is NOT this run's (the password step-up, a sign-in): nothing queues behind it, so the dialog itself waits
    h.S.fire({ title: 'the shell asks for a password' });
    ask(s, ch, 5, MAIL, '/api/five');
    await h.until(() => h.sent.length === 5);
    await h.advance(3000);
    expect(h.dialog()).toBeNull();
    expect(h.S.current().title).toBe('the shell asks for a password');
    h.S.close();
    await h.advance(300);
    await h.shown();
    expect(h.el('.ysc-what').textContent).toBe('It asks to do /api/five.');
  });

  test('questions posted while a confirmation is open are held too: one more than a run may ask does not end the run under the reader; the limit applies once they go on', async () => {
    h = confirmHost({ outside: (p) => p === '/api/one', label: (p) => 'do ' + p });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/one');
    await h.shown();
    for (let i = 0; i < 6; i++) s.fromBox(ch, { t: 'ask', id: 10 + i, question: 'q' + i });   // the limit is 5
    await h.advance(60000);
    expect(s.result()).toBeNull();                                         // still running, and
    expect(h.dialog()).not.toBeNull();                                     // the dialog is still there to be read
    expect(h.S.fired).toEqual([]);
    h.el('.ysc-no').click();
    await h.until(() => s.result() !== null, 'the run ends on the sixth question');
    expect(s.result()).toMatchObject({ ok: false, killed: 'ask cap', asks: 5 });
  });

  test('two runs at once (the Code window and a snippet view): still one dialog on screen; the second run\'s waits for the first to be answered', async () => {
    h = confirmHost({ outside: () => true, label: (p) => 'do ' + p });
    const a = h.start({ runId: 9 });
    const cha = a.ready();
    const b = h.start({ runId: 10 });
    const chb = b.ready();
    expect(chb).not.toBe(cha);
    ask(a, cha, 1, MAIL, '/api/from-a');
    await h.shown();
    ask(b, chb, 1, MAIL, '/api/from-b');
    await h.until(() => h.sent.length === 2);
    await h.advance(3000);
    expect(h.w.document.querySelectorAll('.yc-sealed-confirm').length).toBe(1);
    expect(h.el('.ysc-what').textContent).toBe('It asks to do /api/from-a.');
    h.el('.ysc-no').click();
    await h.advance(300);
    await h.until(() => !!h.dialog() && h.el('.ysc-what').textContent === 'It asks to do /api/from-b.', 'the other run\'s confirmation');
    expect(h.w.document.querySelectorAll('.yc-sealed-confirm').length).toBe(1);
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(chb).length === 1);
    // each run's confirmation was recorded against its own run, and sent with its own tag
    expect(h.mints().map((m) => m[0])).toEqual(['/api/code-box/runs/10/confirm']);
    expect(h.confirmed().map((c) => [c[0], c[3][RUN]])).toEqual([['/api/from-b', '10']]);
    expect(replies(cha)[0]).toMatchObject({ ok: false, body: { code: 'code_run_declined' } });
  });

  test('the cap: 20 confirmations in a run; the 21st request that needs one ends the run and is not shown', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    expect(h.w.ycSealedBox.LIMITS.confirms).toBe(20);
    for (let i = 1; i <= 20; i++) {
      ask(s, ch, i);
      await h.shown();
      h.el('.ysc-no').click();
      await h.until(() => replies(ch).length === i);
    }
    expect(s.result()).toBeNull();
    ask(s, ch, 21);
    await h.until(() => s.result() !== null, 'the end of the run');
    expect(s.result()).toMatchObject({ ok: false, killed: 'confirm cap' });
    expect(h.dialog()).toBeNull();
    expect(h.mints()).toEqual([]);
  });

  test('the run\'s clock stands still while the person reads, and goes on from where it stopped', async () => {
    h = confirmHost();
    const s = h.start({ wallMs: 10000 });
    const ch = s.ready();
    await h.advance(4000);
    ask(s, ch, 1);
    await h.shown();
    await h.advance(60000);                              // six times the limit, on screen
    expect(s.result()).toBeNull();
    expect(h.dialog()).not.toBeNull();
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
    await h.advance(5999);
    expect(s.result()).toBeNull();
    await h.advance(1);
    expect(s.result()).toMatchObject({ ok: false, killed: 'time limit' });
  });

  test('the run ends under the dialog (Stop): the dialog goes, nothing is recorded or sent', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    const yes = h.el('.ysc-yes');
    s.r.stop();
    await h.tick();
    expect(h.dialog()).toBeNull();
    expect(s.result()).toMatchObject({ killed: 'stopped' });
    yes.click();                                         // the button that was on screen is dead
    await h.advance(1000);
    await h.until(() => true);
    expect(h.mints()).toEqual([]);
    expect(h.confirmed()).toEqual([]);
  });

  test('the box cannot confirm, forge or skip: nothing it sends is a yes, a token or a header', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    // every kind of message a box could invent while the dialog is up
    for (const m of [
      { t: 'confirm', id: 1, yes: true }, { t: 'confirmed', id: 1 }, { t: 'res', id: 1, ok: true, value: true }, { t: 'answer', id: 1, value: true },
      { t: 'ask-answer', value: 'yes' }, { t: 'click', target: '.ysc-yes' }, { t: 'api', id: 'x' }, { t: 'log', level: 'log', args: ['<button class="ysc-yes">'] },
    ]) s.fromBox(ch, m);
    for (const m of [{ t: 'confirm', yes: true }, { t: 'ready' }, { t: 'yes' }]) { s.fromWindow(m); s.fromWindow(m, h.w); }
    await h.advance(500);
    expect(h.dialog()).not.toBeNull();
    expect(h.mints()).toEqual([]);
    expect(h.confirmed()).toEqual([]);
    expect(h.el('.ysc-note').textContent).toContain('Confirmation 1 of');
    h.el('.ysc-no').click();
    await h.until(() => !h.dialog());
    // the code cannot call the mint route: a tagged request there is the server's to refuse (rule code-runs),
    // and the host tags every call of the box's
    s.fromBox(ch, { t: 'api', id: 3, method: 'POST', path: '/api/code-box/runs/9/confirm', body: { method: 'POST', path: '/api/mail/send', body_sha256: sha(JSON.stringify(MAIL)) } });
    await h.until(() => h.sent.length === 2);
    expect(Object.getOwnPropertyNames(h.sent[1][3])).toEqual([RUN]);
    // a call that brings its own "confirmation": the extra fields are not read, and it is asked like any other
    s.fromBox(ch, { t: 'api', id: 2, method: 'POST', path: '/api/mail/send', body: h.w.JSON.parse(JSON.stringify(MAIL)),
      headers: { [CONFIRM]: 'tok-forged', [RUN]: '1' }, confirm: 'tok-forged', token: 'tok-forged', confirmed: true });
    await h.until(() => h.sent.length === 3);
    expect(h.sent[2]).toHaveLength(4);
    expect(Object.getOwnPropertyNames(h.sent[2][3])).toEqual([RUN]);
    expect(h.sent[2][3][RUN]).toBe('9');
    await h.shown();
    expect(h.el('.ysc-note').textContent).toContain('Confirmation 2 of');
    expect(h.confirmed()).toEqual([]);
  });

  // ── a long request: "Send it" waits until nothing of it is still below a fold ──
  // jsdom lays nothing out: every size is 0, so every block "fits". These tests give two blocks a size by class.
  function geometry(w, sizes) {
    const P = w.HTMLElement.prototype;
    const of = (el) => { for (const k of Object.keys(sizes)) if (el.classList.contains(k)) return sizes[k]; return null; };
    Object.defineProperty(P, 'scrollHeight', { configurable: true, get() { const g = of(this); return g ? g[0] : 0; } });
    Object.defineProperty(P, 'clientHeight', { configurable: true, get() { const g = of(this); return g ? g[1] : 0; } });
    Object.defineProperty(P, 'scrollTop', { configurable: true, get() { return this.__top || 0; }, set(v) { this.__top = v; } });
  }
  const scrollTo = (el, top) => { el.scrollTop = top; el.dispatchEvent(new h.w.Event('scroll')); };
  const SCROLL_HINT = 'Scroll to the end of the request and of its content to switch on \u201cSend it\u201d.';

  test('long content: its size is stated, and "Send it" stays dead after the 1.5 s until the content has been scrolled to its end', async () => {
    h = confirmHost();
    geometry(h.w, { 'ysc-content': [900, 300] });
    const s = h.start();
    const ch = s.ready();
    const long = { to: 'someone@example.test', body: Array.from({ length: 80 }, (_, i) => 'line ' + i).join('\n') };
    ask(s, ch, 1, long);
    await h.shown();
    const pretty = JSON.stringify(long, null, 2);
    expect(h.el('.ysc-content').previousSibling.textContent).toBe(`Content: ${pretty.length} character(s) on ${pretty.split('\n').length} line(s), as shown below`);
    expect(pretty.split('\n').length).toBe(4);
    expect([h.el('.ysc-scroll').hidden, h.el('.ysc-scroll').textContent, h.el('.ysc-scroll').getAttribute('role')]).toEqual([false, SCROLL_HINT, 'status']);
    await h.arm();
    await h.advance(60000);
    expect(h.el('.ysc-yes').disabled).toBe(true);                    // time alone does not switch it on
    h.el('.ysc-yes').click();
    await h.advance(100);
    expect(h.mints()).toEqual([]);
    scrollTo(h.el('.ysc-content'), 300);                             // half way
    expect(h.el('.ysc-yes').disabled).toBe(true);
    scrollTo(h.el('.ysc-content'), 597);                             // 3 px short of the end
    expect(h.el('.ysc-yes').disabled).toBe(true);
    scrollTo(h.el('.ysc-content'), 598);                             // the end, to within 2 px
    expect([h.el('.ysc-yes').disabled, h.el('.ysc-scroll').hidden]).toEqual([false, true]);
    scrollTo(h.el('.ysc-content'), 0);                               // seen is seen
    expect(h.el('.ysc-yes').disabled).toBe(false);
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0].ok).toBe(true);
  });

  test('the end is reached with no scroll event (a page that draws no frames, a block that came to fit): the dialog reads its layout again within its own poll', async () => {
    h = confirmHost();
    geometry(h.w, { 'ysc-content': [900, 300] });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL);
    await h.shown();
    await h.arm();
    expect(h.el('.ysc-yes').disabled).toBe(true);
    h.el('.ysc-content').scrollTop = 600;                              // at its end, and no event says so
    expect(h.el('.ysc-yes').disabled).toBe(true);
    await h.advance(300);
    expect([h.el('.ysc-yes').disabled, h.el('.ysc-scroll').hidden]).toEqual([false, true]);
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
  });

  test('a long request line: the dialog\'s own body must reach its end too, it becomes a Tab stop, and reading first does not skip the 1.5 s', async () => {
    h = confirmHost();
    geometry(h.w, { 'ysc-body': [1200, 500], 'ysc-content': [900, 300] });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/mail/send?' + Array.from({ length: 60 }, (_, i) => 'p' + i + '=v' + i).join('&'));
    await h.shown();
    expect([h.el('.ysc-body').tabIndex, h.el('.ysc-content').tabIndex]).toEqual([0, 0]);
    scrollTo(h.el('.ysc-content'), 600);
    scrollTo(h.el('.ysc-body'), 700);
    expect(h.el('.ysc-scroll').hidden).toBe(true);                   // all of it has been seen…
    expect(h.el('.ysc-yes').disabled).toBe(true);                    // …and the button is still not armed
    await h.advance(h.w.ycSealedBox.ARM_MS - 1);
    expect(h.el('.ysc-yes').disabled).toBe(true);
    await h.advance(1);
    expect(h.el('.ysc-yes').disabled).toBe(false);
    // Tab walks body → content → Don't send → Send it → body
    const order = [];
    h.el('.ysc-no').focus();
    for (let i = 0; i < 4; i++) { h.key(h.w.document.activeElement, 'Tab'); order.push(h.w.document.activeElement.className); }
    expect(order).toEqual(['ysc-btn ysc-yes', 'ysc-body', 'ysc-content', 'ysc-btn ysc-no']);
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
  });

  test('one of the two still unread keeps it dead: the content at its end, the body not', async () => {
    h = confirmHost();
    geometry(h.w, { 'ysc-body': [1200, 500], 'ysc-content': [900, 300] });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    scrollTo(h.el('.ysc-content'), 600);
    expect([h.el('.ysc-yes').disabled, h.el('.ysc-scroll').hidden]).toEqual([true, false]);
    scrollTo(h.el('.ysc-body'), 700);
    expect([h.el('.ysc-yes').disabled, h.el('.ysc-scroll').hidden]).toEqual([false, true]);
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
  });

  test('a request that fits needs no scrolling: the body is no Tab stop, and the hint is not shown', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    expect([h.el('.ysc-body').tabIndex, h.el('.ysc-scroll').hidden, h.el('.ysc-yes').disabled]).toEqual([-1, true, true]);
    await h.arm();
    expect(h.el('.ysc-yes').disabled).toBe(false);
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
  });

  // ── letters outside A–Z ──
  const LETTERS = 'This request contains letters that are not plain A\u2013Z. Letters from other alphabets can look exactly like English ones, so a name or an address that looks familiar may be a different one. Check names and addresses carefully.';
  test.each([
    ['in the content', { to: 'p\u0430ypal@example.test' }, '/api/mail/send'],
    ['in a parameter, written out', MAIL, '/api/mail/send?to=\u0430'],
    ['in a parameter, percent-encoded', MAIL, '/api/mail/send?to=%D0%B0'],
    ['in the address itself, percent-encoded', MAIL, '/api/mail/send/%D0%B0'],
    ['in a parameter\'s name', MAIL, '/api/mail/send?%D0%B0=1'],
  ])('letters that are not plain A–Z are pointed out, in the words of the snippet view\'s line (%s)', async (_n, body, p) => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, body, p);
    await h.shown();
    expect([h.el('.ysc-letters').hidden, h.el('.ysc-letters').textContent]).toEqual([false, LETTERS]);
    expect(h.el('.ysc-letters').classList.contains('ysc-warn')).toBe(true);
    // above the request, where a long request cannot push it out of sight
    const kids = Array.from(h.el('.ysc-body').children);
    expect(kids.indexOf(h.el('.ysc-letters'))).toBeLessThan(kids.indexOf(h.el('.ysc-req').parentNode));
    expect(kids.indexOf(h.el('.ysc-warn'))).toBeLessThan(kids.indexOf(h.el('.ysc-req').parentNode));
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
  });
  test('a request in plain letters, digits and signs says nothing about letters', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/mail/send?to=a%40b.test&n=1%2B1');
    await h.shown();
    expect([h.el('.ysc-letters').hidden, h.el('.ysc-letters').textContent]).toEqual([true, '']);
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 1);
  });

  // ── the address parameters, decoded ──
  test('beside the request line as sent, each parameter is shown decoded, one per line, as text; one that cannot be decoded is shown as sent and says so', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    const p = '/api/mail/send?to=a%40b.test&note=hello+there%21&bad=%E0%A4%A&z=%E2%80%AEx&=lone&flag&&html=%3Cb%3Ehi%3C%2Fb%3E&two=a%0Ab+%3D+c';
    ask(s, ch, 1, MAIL, p);
    await h.shown();
    expect(h.el('.ysc-req').textContent).toBe('POST ' + p);                       // the line as sent is untouched
    expect(h.el('.ysc-query').previousSibling.textContent).toBe('The address parameters, decoded');
    expect(h.el('.ysc-query').textContent.split('\n')).toEqual([
      'to = a@b.test',
      'note = hello there!',
      'bad = %E0%A4%A   (could not be decoded: shown as sent)',
      'z = \u27e8U+202E\u27e9x',
      ' = lone',
      'flag = ',
      'html = <b>hi</b>',
      'two = a\u27e8U+000A\u27e9b = c',                                           // a line break in a value cannot fake a second parameter
    ]);
    expect(h.el('.ysc-query').children.length).toBe(0);
    expect(h.el('.ysc-warn').textContent).toContain('contains 2 hidden');         // the two decoded ones, each counted once
    // what is minted and sent is the address as the code wrote it
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(h.mints()[0][2].path).toBe(p);
    expect(h.confirmed()[0][0]).toBe(p);
  });
  test('an address without parameters shows no decoded block; a hidden character written out in one is counted once', async () => {
    h = confirmHost();
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    expect(h.el('.ysc-query')).toBeNull();
    h.el('.ysc-no').click();
    await h.until(() => !h.dialog());
    ask(s, ch, 2, MAIL, '/api/mail/send?x=\u2066y');
    await h.shown();
    expect(h.el('.ysc-query').textContent).toBe('x = \u27e8U+2066\u27e9y');
    expect(h.el('.ysc-warn').textContent).toContain('contains 1 hidden');
  });
  // ── the address itself, decoded ──
  test('a path with a percent-escape is shown a second time, decoded, under the request line as sent: text only, hidden characters marked and counted once', async () => {
    h = confirmHost({ outside: () => true });
    const s = h.start();
    const ch = s.ready();
    const p = '/api/phone-lines/%61ll/re%E2%80%AEad/%3Cb%3E?x=1';
    ask(s, ch, 1, MAIL, p);
    await h.shown();
    expect(h.el('.ysc-req').textContent).toBe('POST ' + p);                       // the line as sent is untouched
    expect(h.el('.ysc-path').previousSibling.textContent).toBe('The address, decoded');
    expect(h.el('.ysc-path').previousSibling.previousSibling).toBe(h.el('.ysc-req'));
    expect(h.el('.ysc-path').textContent).toBe('/api/phone-lines/all/re\u27e8U+202E\u27e9ad/<b>');
    expect(h.el('.ysc-path').children.length).toBe(0);
    expect(h.el('.ysc-path').nextSibling.textContent).toBe('The address parameters, decoded');
    expect(h.el('.ysc-warn').hidden).toBe(false);
    expect(h.el('.ysc-warn').textContent).toContain('contains 1 hidden');
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(h.mints()[0][2].path).toBe(p);                                         // minted and sent as the code wrote it
    expect(h.confirmed()[0][0]).toBe(p);
  });
  test('no escape in the path: no decoded line (one in the parameters alone does not make one); an escape that cannot be decoded is shown as sent and says so', async () => {
    h = confirmHost({ outside: () => true });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/mail/send?to=a%40b.test');
    await h.shown();
    expect(h.el('.ysc-path')).toBeNull();
    h.el('.ysc-no').click();
    await h.until(() => !h.dialog());
    ask(s, ch, 2, MAIL, '/api/x/%E0%A4%A/y\u2066');
    await h.shown();
    expect(h.el('.ysc-path').textContent).toBe('/api/x/%E0%A4%A/y\u27e8U+2066\u27e9   (could not be decoded: shown as sent)');
    expect(h.el('.ysc-warn').textContent).toContain('contains 1 hidden');         // written out: the same one in both spellings
  });
  test('_decodePath on its own', () => {
    h = confirmHost();
    const d = (p) => h.w.ycSealedBox._decodePath(p, h.w.ycHiddenText);
    expect(d('/a/b')).toBeNull();
    expect(d('/a/b?x=%41')).toBeNull();
    expect(d('/a/%62')).toEqual({ text: '/a/b', n: 0 });
    expect(d('/a/%62?x=%zz')).toEqual({ text: '/a/b', n: 0 });
    expect(d('/a/%zz')).toEqual({ text: '/a/%zz   (could not be decoded: shown as sent)', n: 0 });
    expect(d('/a/%E2%80%8B')).toEqual({ text: '/a/\u27e8U+200B\u27e9', n: 1 });
    expect(h.w.ycSealedBox._confirmText.path).toBe('The address, decoded');
  });
  test('_decodeQuery on its own: pure, bounded by the address', () => {
    h = confirmHost();
    const d = (p) => h.w.ycSealedBox._decodeQuery(p, h.w.ycHiddenText);
    expect(d('/a')).toBeNull();
    expect(d('/a?')).toBeNull();
    expect(d('/a?&&')).toBeNull();
    expect(d('/a?a=b=c')).toMatchObject({ text: 'a = b=c', n: 0 });
    expect(d('/a?a=%zz')).toMatchObject({ text: 'a = %zz   (could not be decoded: shown as sent)', n: 0 });
    expect(d('/a?a=1?b=2')).toMatchObject({ text: 'a = 1?b=2' });
    expect(d('/a?k%20y=v%26w')).toMatchObject({ text: 'k y = v&w' });
  });

  // ── a request with no content ──
  test.each([['no body', null, '(no content)', 'Content'], ['an empty object', {}, '{}', 'Content: 2 character(s) on 1 line(s), as shown below']])(
    'the confirmation of a request with %s is minted for the hash of nothing, the value the server binds for it', async (_n, body, shown, label) => {
      h = confirmHost();
      const s = h.start();
      const ch = s.ready();
      ask(s, ch, 1, body);
      await h.shown();
      expect([h.el('.ysc-content').textContent, h.el('.ysc-content').previousSibling.textContent]).toEqual([shown, label]);
      await h.arm();
      h.el('.ysc-yes').click();
      await h.until(() => replies(ch).length === 1);
      expect(h.mints()[0][2]).toEqual({ method: 'POST', path: '/api/mail/send', body_sha256: sha('') });
      expect(JSON.stringify(h.confirmed()[0][2])).toBe(body === null ? 'null' : '{}');
      expect(h.w.ycSealedBox._boundText(null)).toBe('');
      expect(h.w.ycSealedBox._boundText('{}')).toBe('');
      expect(h.w.ycSealedBox._boundText('{"a":{}}')).toBe('{"a":{}}');
      expect(h.w.ycSealedBox._boundText('[]')).toBe('[]');
    });

  test('only the server\'s own "confirm this" opens the dialog: any other refusal goes to the code as it is', async () => {
    const answers = {
      '/api/a': need('send an email', 'code_run_confirm_invalid'),
      '/api/b': Object.assign(new Error('refused'), { status: 403, body: { code: 'code_run_refused', rule: 'never', label: 'send an email' } }),
      '/api/c': Object.assign(new Error('x'), { status: 428, body: { code: 'code_run_confirm_required' } }),
      '/api/d': Object.assign(new Error('x'), { status: 428, body: { code: 'code_run_confirm_required', label: ['send'] } }),
      '/api/e': Object.assign(new Error('x'), { status: 400, body: { code: 'code_run_confirm_required', label: 'send an email' } }),
      '/api/f': Object.assign(new Error('x'), { status: 428, body: { code: 'code_run_confirm_required', label: '' } }),
    };
    h = confirmHost();
    h.w.apiSend = function (p) { h.sent.push(Array.prototype.slice.call(arguments)); return Promise.reject(answers[p]); };
    const s = h.start();
    const ch = s.ready();
    let id = 0;
    for (const p of Object.keys(answers)) ask(s, ch, ++id, MAIL, p);
    await h.until(() => replies(ch).length === 6);
    await h.advance(1000);
    expect(h.dialog()).toBeNull();
    expect(replies(ch).map((r) => [r.ok, r.status])).toEqual([[false, 428], [false, 403], [false, 428], [false, 428], [false, 400], [false, 428]]);
    expect(h.sent).toHaveLength(6);
  });

  // ── a token that is "not good" when the confirmed request is sent ──
  // The first confirmed sending is answered by hand: `late` ms after it went out, with the gate's "not good".
  async function spentAfter(late, { mint } = {}) {
    const hold = [];
    h = confirmHost({
      onSend: (a, n) => (n === 1 ? new Promise((_res, rej) => hold.push(rej)) : Promise.resolve({ delivered: n })),
      ...(mint ? { onMint: mint } : {}),
    });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.confirmed().length === 1, 'the confirmed sending');
    if (late > 0) await h.advance(late);
    hold[0](need('send an email', 'code_run_confirm_invalid'));
    await h.until(() => replies(ch).length === 1);
    return { s, ch };
  }
  test('a token that RAN OUT while the person stood at a prompt of the shell\'s (its whole life has passed since it was minted) gets ONE new one for the SAME text, without asking again', async () => {
    const { ch } = await spentAfter(120000);
    expect(replies(ch)[0]).toEqual({ t: 'res', id: 1, ok: true, value: { delivered: 2 } });
    expect(h.mints()).toHaveLength(2);
    expect(h.mints()[1][2]).toEqual(h.mints()[0][2]);
    expect(h.confirmed().map((a) => [a[0], a[1], JSON.stringify(a[2]), a[3][CONFIRM]])).toEqual([
      ['/api/mail/send', 'POST', JSON.stringify(MAIL), 'tok-1'], ['/api/mail/send', 'POST', JSON.stringify(MAIL), 'tok-2']]);
    expect(h.dialog()).toBeNull();
  });
  test.each([[0], [5000], [119999]])('a token "not good" INSIDE its life (%i ms after it was minted) was spent, so its request may already have been acted on: no new token, no second sending, no second dialog — the code is told the gate\'s answer', async (late) => {
    const { ch } = await spentAfter(late);
    expect(replies(ch)[0]).toMatchObject({ t: 'res', id: 1, ok: false, status: 428, body: { code: 'code_run_confirm_invalid' }, method: 'POST', path: '/api/mail/send' });
    expect([h.mints().length, h.confirmed().length]).toEqual([1, 1]);
    await h.advance(3000);
    expect(h.dialog()).toBeNull();
  });
  test.each([
    ['says no life', () => Promise.resolve({ status: 'success', token: 'tok-x' })],
    ['says a life that is not a number', () => Promise.resolve({ status: 'success', token: 'tok-x', expires_in_s: '2m' })],
    ['says a life of nothing', () => Promise.resolve({ status: 'success', token: 'tok-x', expires_in_s: 0 })],
    ['says a life longer than any token has', () => Promise.resolve({ status: 'success', token: 'tok-x', expires_in_s: 1e9 })],
  ])('a mint answer that %s: the host cannot know the token ran out, so it never asks for another', async (_n, mint) => {
    const { ch } = await spentAfter(600000 - 5000, { mint });
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 428, body: { code: 'code_run_confirm_invalid' } });
    expect([h.mints().length, h.confirmed().length]).toEqual([1, 1]);
  });
  test('the life is the mint answer\'s own, counted from when that answer came; and one new token is all a yes gets (REMINTS = 1)', async () => {
    // a 30-second token: over at 30 s, not at 29.999
    let r = await spentAfter(29999, { mint: () => Promise.resolve({ token: 'tok-s', expires_in_s: 30 }) });
    expect([h.mints().length, replies(r.ch)[0].ok]).toEqual([1, false]);
    h.close();
    r = await spentAfter(30000, { mint: () => Promise.resolve({ token: 'tok-s', expires_in_s: 30 }) });
    expect([h.mints().length, replies(r.ch)[0].ok]).toEqual([2, true]);
    h.close();
    // every sending "not good" after the token's life: two sendings, then the code is told
    expect(SEALED_SRC).toContain('var REMINTS = 1;');
    const hold = [];
    h = confirmHost({ onSend: () => new Promise((_res, rej) => hold.push(rej)) });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    h.el('.ysc-yes').click();
    for (const n of [1, 2]) {
      await h.until(() => h.confirmed().length === n, 'sending ' + n);
      await h.advance(120000);
      hold[n - 1](need('send an email', 'code_run_confirm_invalid'));
    }
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 428, body: { code: 'code_run_confirm_invalid' } });
    expect([h.mints().length, h.confirmed().length]).toEqual([2, 2]);
  });

  // ── what was held goes out AFTER the confirmed request ──
  test('on "Send it" the confirmed request is sent and ANSWERED first: what the box posted meanwhile is still held while it is on its way, and so is the next dialog', async () => {
    const hold = [];
    h = confirmHost({ outside: (p) => /^\/api\/(one|two)$/.test(p), label: (p) => 'do ' + p, onSend: () => new Promise((res) => hold.push(res)) });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/one');
    await h.shown();
    s.fromBox(ch, { t: 'api', id: 6, method: 'POST', path: '/api/plain', body: { n: 1 } });
    s.fromBox(ch, { t: 'ask', id: 3, question: 'Which one?' });
    ask(s, ch, 2, MAIL, '/api/two');
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.confirmed().length === 1, 'the confirmed sending');
    // the confirmed request is on its way and not yet answered: nothing else has gone, nothing else is asked
    await h.advance(5000);
    s.fromBox(ch, { t: 'api', id: 7, method: 'GET', path: '/api/read' });            // posted while it is on its way: held too
    await h.advance(5000);
    expect(h.sent.map((a) => a[0])).toEqual(['/api/one', '/api/code-box/runs/9/confirm', '/api/one']);
    expect(replies(ch)).toEqual([]);
    expect(h.S.fired).toEqual([]);
    expect(h.dialog()).toBeNull();
    // answered: now they go, in the order the box posted them
    hold[0]({ delivered: true });
    await h.until(() => h.sent.length === 6);
    expect(h.sent.slice(3).map((a) => a[0])).toEqual(['/api/plain', '/api/two', '/api/read']);
    await h.until(() => replies(ch).length === 3);
    expect(replies(ch).map((r) => [r.id, r.ok])).toEqual([[1, true], [6, true], [7, true]]);
    await h.until(() => h.S.fired.length === 1, 'the ask');
    h.S.answer('this one');
    await h.advance(300);
    await h.shown();
    expect(h.el('.ysc-what').textContent).toBe('It asks to do /api/two.');
  });
  test('the same when the confirmed request FAILS, and when the yes could not be recorded: what was held goes on once that is known, not before', async () => {
    const hold = [];
    h = confirmHost({ outside: (p) => p === '/api/one', label: (p) => 'do ' + p, onSend: () => new Promise((_res, rej) => hold.push(rej)) });
    let s = h.start();
    let ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/one');
    await h.shown();
    s.fromBox(ch, { t: 'api', id: 6, method: 'POST', path: '/api/plain', body: { n: 1 } });
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.confirmed().length === 1, 'the confirmed sending');
    await h.advance(5000);
    expect(h.sent.map((a) => a[0])).not.toContain('/api/plain');
    hold[0](Object.assign(new Error('Server said no'), { status: 500, body: { error: 'x' } }));
    await h.until(() => replies(ch).length === 2);
    expect(replies(ch).map((r) => [r.id, r.ok])).toEqual([[1, false], [6, true]]);
    expect(h.sent[h.sent.length - 1][0]).toBe('/api/plain');
    h.close();
    // the mint itself is slow, then refused
    const mints = [];
    h = confirmHost({ outside: (p) => p === '/api/one', label: (p) => 'do ' + p, onMint: () => new Promise((_res, rej) => mints.push(rej)) });
    s = h.start();
    ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/one');
    await h.shown();
    s.fromBox(ch, { t: 'api', id: 6, method: 'POST', path: '/api/plain', body: { n: 1 } });
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.mints().length === 1, 'the mint');
    await h.advance(5000);
    expect(h.sent.map((a) => a[0])).not.toContain('/api/plain');
    mints[0](new Error('down'));
    await h.until(() => replies(ch).length === 2);
    expect(replies(ch).map((r) => [r.id, r.ok])).toEqual([[1, false], [6, true]]);
    expect(h.confirmed()).toEqual([]);
  });
  test('the run\'s clock goes again from the answer: a confirmed request that is never answered does not hold the run open past its limit', async () => {
    h = confirmHost({ onSend: () => new Promise(() => {}) });
    const s = h.start({ wallMs: 60000 });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.advance(300000);                                               // reading: the clock stands still
    expect(s.result()).toBeNull();
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.confirmed().length === 1, 'the confirmed sending');
    await h.advance(60000);
    expect(s.result()).toMatchObject({ ok: false, killed: 'time limit' });
    expect(replies(ch)).toEqual([]);
  });

  test('any other answer to the confirmed sending is the code\'s answer: no second sending', async () => {
    h = confirmHost({ onSend: () => Promise.reject(Object.assign(new Error('Server said no'), { status: 500, body: { error: 'x' } })) });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 500, error: 'Server said no' });
    expect([h.mints().length, h.confirmed().length]).toEqual([1, 1]);
  });

  test.each([
    ['the server refuses to record it (the cap, the run over)', { onMint: () => Promise.reject(Object.assign(new Error('cap'), { status: 429, body: { code: 'code_run_confirm_cap', token: 'leak' } })) }],
    ['the answer holds no token', { onMint: () => Promise.resolve({ status: 'success' }) }],
    ['the answer\'s token is not text', { onMint: () => Promise.resolve({ token: { a: 1 } }) }],
    ['the page has no Web Crypto', { digest: false }],
  ])('a yes that cannot be recorded (%s): nothing is sent, and the code is told only that', async (_n, opts) => {
    h = confirmHost(opts);
    if (opts.digest === false) Object.defineProperty(h.w, 'crypto', { value: undefined, configurable: true });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown();
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toEqual({ t: 'res', id: 1, ok: false, error: 'The request was not sent: your confirmation could not be recorded.', status: 428,
      body: { code: 'code_run_confirm_failed', message: 'The request was not sent: your confirmation could not be recorded.' }, method: 'POST', path: '/api/mail/send' });
    expect(h.confirmed()).toEqual([]);
    expect(s.result()).toBeNull();
  });

  test('a page that cannot show the request faithfully (no hidden-text module) shows nothing and sends nothing', async () => {
    h = confirmHost({ hidden: false });
    const s = h.start();
    const ch = s.ready();
    ask(s, ch, 1);
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 428, error: 'The request was not sent: this page cannot show a confirmation.', body: { code: 'code_run_confirm_unavailable' } });
    expect(h.dialog()).toBeNull();
    expect([h.mints().length, h.confirmed().length]).toEqual([0, 0]);
  });

  test('the Code window and the snippet view leave the dialog\'s keys alone, and the window names the cap when a run ends on it', () => {
    for (const src of [BOX_SRC, VIEW_SRC]) expect(src).toContain(".closest('.swal2-container, .yc-sealed-confirm')");
    expect(BOX_SRC).toContain("'confirm cap': 'Stopped: too many requests in one run that needed your confirmation.'");
  });

  // ── what the PERSON is told about each request that asked for an OK ──
  // The REAL box under the REAL Code window and the REAL snippet view, in one page: Run is the rendered button, the
  // frame's two channels are the stand-ins above, and the server is the programmable one of confirmHost.
  const FILED = { id: 5, title: 'Mail it', purpose: 'Sends one email.', client_name: 'Example AI', created_at: '2026-12-26T15:04:05.000Z', version: 1, bytes: 9,
    sha256: 'a'.repeat(64), code: 'return 1;', runnable: true, reason: null, withdrawn: false, newer_id: null, mine: true, may_run: true };
  const HOSTS = [['the Code window', 'window'], ['the snippet view', 'view']];
  async function page(kind, opts = {}) {
    let x = null;
    x = confirmHost(Object.assign({}, opts, { other: (a) => {
      const [p, m] = a;
      if (p === '/api/code-box/snippets/5' && m === 'GET') return Promise.resolve({ status: 'success', snippet: FILED });
      if (p === '/api/code-box/runs' && x.failRuns) return Promise.reject(new Error('down'));
      if (p === '/api/code-box/runs') return Promise.resolve(Object.assign({ status: 'success', run_id: 9, mode: 'sealed', lifetime_s: 1800 },
        kind === 'view' ? { snippet_id: 5, sha256: FILED.sha256, code: FILED.code } : {}));
      if (/^\/api\/code-box\/runs\/\d+\/finish$/.test(p)) return Promise.resolve({ status: 'success' });
      if (p === '/api/code-box/snippets/5/withdraw') return Promise.resolve({ status: 'success', id: 5, withdrawn_at: '2026-12-27T10:00:00.000Z' });
      return undefined;
    } }));
    h = x;
    const w = x.w, d = w.document;
    w.firmData = { currentUser: { user: 6, roles: 'staff,su' } };
    if (!w.ycHiddenText) w.eval(HIDDEN_SRC);           // the view cannot draw a snippet without it; a case takes it away afterwards
    w.eval(BOX_SRC);
    const root = kind === 'view' ? '#ycSnippetView' : '#ycCodeBox', k = kind === 'view' ? 'ysv' : 'ycb';
    x.q = (sel) => d.querySelector(root + ' ' + sel);
    if (kind === 'view') {
      w.history.replaceState(null, '', '/?snippet=5');
      w.eval(VIEW_SRC);
      w.ycSnippetView.openPending();
      await x.until(() => x.q('.ysv-run') && !x.q('.ysv-run').hidden && !x.q('.ysv-codewrap').hidden, 'the snippet on screen');
    } else {
      w.openCodeBox();
      x.q('.ycb-sealed').click();
      x.q('textarea').value = 'return 1;';
    }
    if (opts.hidden === false) w.ycHiddenText = undefined;
    x.status = () => x.q('.' + k + '-status').textContent;
    x.out = () => (x.q('.' + k + '-out').hidden ? null : x.q('.' + k + '-out').textContent);
    x.stop = () => x.q('.' + k + '-stop');
    x.record = () => x.q('.yc-sealed-record');
    x.rows = () => Array.from(d.querySelectorAll(root + ' .yc-sealed-record .ysr-row')).map((r) => [r.querySelector('.ysr-what').textContent,
      r.querySelector('.ysr-req').hidden ? null : r.querySelector('.ysr-req').textContent, r.getAttribute('data-phase'), r.getAttribute('data-outcome')]);
    x.q('.' + k + '-run').click();
    await x.until(() => !!d.querySelector('iframe.yc-sealed-frame'), 'the run\'s frame');
    const s = x.attach();
    const ch = s.ready();
    x.over = () => x.until(() => !/Recording outcome|^Running|^Paused/.test(x.status()) && x.sent.some((a) => /\/finish$/.test(a[0])), 'the end of the run');
    return { x, s, ch };
  }

  const PAUSED = 'Paused: waiting for your answer. The request that needs your OK has not been sent.';
  const REQ = 'POST /api/mail/send';
  const yes = async (x) => { await x.shown(); await x.arm(); x.el('.ysc-yes').click(); };
  const no = async (x) => { await x.shown(); x.el('.ysc-no').click(); };
  const finishCalls = (x) => x.sent.filter((a) => /\/finish$/.test(a[0]));

  describe.each(HOSTS)('what the person is told about a request that asked for an OK, in %s', (_n, kind) => {
    const k = kind === 'view' ? 'ysv' : 'ycb';

    test('a run with no such request: the status is the old one to the letter, and no record is on screen', async () => {
      const { x, s, ch } = await page(kind);
      expect(x.status()).toBe('Running…');
      s.fromBox(ch, { t: 'done', ok: true, value: 7 });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\.$/);
      expect(x.out()).toBe('7');
      expect(x.record().hidden).toBe(true);
      expect(x.rows()).toEqual([]);
    });

    test('(a) OK given, answered without an error, the code returns nothing: paused while asked, "being sent" after the yes, then sent and counted', async () => {
      let answer;
      const { x, s, ch } = await page(kind, { onSend: () => new Promise((r) => { answer = r; }) });
      expect(x.record().hidden).toBe(true);
      ask(s, ch, 1);
      await x.shown();
      expect(x.status()).toBe(PAUSED);
      expect(x.record().hidden).toBe(false);
      expect(x.el('.ysc-req').textContent).toBe(REQ);            // the row repeats the dialog's own request line
      expect(x.rows()).toEqual([['Request 1: waiting for your answer. Not sent.', REQ, 'asked', null]]);
      expect(x.sent.filter((a) => a[0] === '/api/mail/send')).toHaveLength(1);   // the refused attempt only
      // a block of its own, directly above the output and not in it
      expect(x.record().nextElementSibling).toBe(x.q('.' + k + '-out'));
      expect(x.q('.' + k + '-out').contains(x.record())).toBe(false);
      expect(x.record().querySelector('.ysr-head').textContent).toBe('Requests in this run that needed your OK. Written by YisraCase, not by the code.');
      await x.arm();
      x.el('.ysc-yes').click();
      await x.until(() => x.confirmed().length === 1);
      expect(x.status()).toBe('Running…');
      expect(x.rows()).toEqual([['Request 1: you chose to send it. It is being sent.', REQ, 'sending', null]]);
      answer({ status: 'success', note: 'ANSWER-SECRET' });
      await x.until(() => replies(ch).length === 1);
      expect(x.rows()).toEqual([['Request 1: sent. The server answered OK.', REQ, 'ended', 'sent_ok']]);
      expect(x.status()).toBe('Running…');
      s.fromBox(ch, { t: 'done', ok: true, value: undefined });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request sent with your OK\.$/);
      expect(x.out()).toBe('undefined');
      expect(x.rows()).toEqual([['Request 1: sent. The server answered OK.', REQ, 'ended', 'sent_ok']]);
      expect(x.record().textContent).not.toContain('ANSWER-SECRET');
      expect(x.record().textContent).not.toContain('tok-1');
      // what the server is told of the run is what it was told before
      expect(finishCalls(x)).toEqual([['/api/code-box/runs/9/finish', 'POST', { status: 'success', duration_ms: expect.any(Number) }]]);
    });

    test.each([
      // An error answer is never called "sent": the shell's apiSend ends the same way when nothing went out (the
      // person said no to "the office is closed" → 409, cancelled the password prompt → 401, the gate said 428).
      ['an error from the server (500)', () => Promise.reject(Object.assign(new Error('boom'), { status: 500, body: { error: 'ERR-SECRET' } })),
        'Request 1: the server answered with an error (HTTP 500). See the result below.', 'answered_error', '1 request answered with an error.'],
      ['a refusal from the server (403)', () => Promise.reject(Object.assign(new Error('no'), { status: 403, body: { code: 'code_run_confirm_failed' } })),
        'Request 1: the server answered with an error (HTTP 403). See the result below.', 'answered_error', '1 request answered with an error.'],
      ['"the office is closed — send anyway?" answered No in the shell (409: nothing went out)', () => Promise.reject(Object.assign(new Error('closed'), { status: 409, body: { code: 'FIRM_CLOSED', message: 'ERR-SECRET' } })),
        'Request 1: the server answered with an error (HTTP 409). See the result below.', 'answered_error', '1 request answered with an error.'],
      ['the shell\'s password prompt cancelled (401: nothing went out)', () => Promise.reject(Object.assign(new Error('elevate'), { status: 401, body: { code: 'elevation_required' } })),
        'Request 1: the server answered with an error (HTTP 401). See the result below.', 'answered_error', '1 request answered with an error.'],
      ['the gate refusing the confirmed sending (428)', () => Promise.reject(Object.assign(new Error('gate'), { status: 428, body: { code: 'code_run_confirm_required', label: 'send an email' } })),
        'Request 1: the server answered with an error (HTTP 428). See the result below.', 'answered_error', '1 request answered with an error.'],
      ['no answer at all', () => Promise.reject(new TypeError('Failed to fetch')),
        'Request 1: sent, but no answer came back. It is not known whether it was received.', 'no_answer', '1 request sent with no answer seen.'],
      ['a failure whose status is no HTTP number', () => Promise.reject(Object.assign(new Error('odd'), { status: 4040 })),
        'Request 1: sent, but no answer came back. It is not known whether it was received.', 'no_answer', '1 request sent with no answer seen.'],
    ])('(b) OK given, then %s', async (_c, onSend, line, outcome, count) => {
      const { x, s, ch } = await page(kind, { onSend });
      ask(s, ch, 1);
      await yes(x);
      await x.until(() => replies(ch).length === 1);
      expect(x.rows()).toEqual([[line, REQ, 'ended', outcome]]);
      expect(line).not.toMatch(/^Request 1: sent\b(?!, but)/);    // only an answer without an error is called sent
      s.fromBox(ch, { t: 'done', ok: false, error: 'Error: it failed' });
      await x.over();
      expect(x.status()).toMatch(new RegExp('^Threw an error in \\d+ ms\\. ' + count.replace(/\./g, '\\.') + '$'));
      expect(x.out()).toBe('Error: it failed');
      expect(x.status()).not.toMatch(/sent with your OK/);
      expect(x.record().textContent).not.toContain('ERR-SECRET');
    });

    test('(b) one answered OK and one answered with an error: counted apart', async () => {
      let n = 0;
      const { x, s, ch } = await page(kind, { onSend: () => (++n === 1 ? Promise.resolve({ status: 'success' }) : Promise.reject(Object.assign(new Error('boom'), { status: 500 }))) });
      ask(s, ch, 1);
      await yes(x);
      await x.until(() => replies(ch).length === 1);
      ask(s, ch, 2, MAIL, '/api/mail/send?n=2');
      await yes(x);
      await x.until(() => replies(ch).length === 2);
      s.fromBox(ch, { t: 'done', ok: true, value: undefined });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request sent with your OK, 1 answered with an error\.$/);
      expect(x.rows().map((r) => r[3])).toEqual(['sent_ok', 'answered_error']);
    });

    test('once handed over, never "not sent": the token ran out, the gate answered 428, and a new token could not be had', async () => {
      let mints = 0;
      const { x, s, ch } = await page(kind, {
        onMint: () => (++mints === 1 ? Promise.resolve({ status: 'success', token: 'tok-a', expires_in_s: 120 }) : Promise.reject(new Error('down'))),
        onSend: () => { h.advance(121000); return Promise.reject(Object.assign(new Error('late'), { status: 428, body: { code: 'code_run_confirm_invalid' } })); },
      });
      ask(s, ch, 1);
      await yes(x);
      await x.until(() => replies(ch).length === 1);
      expect(mints).toBe(2);
      expect(x.rows()).toEqual([['Request 1: the server answered with an error (HTTP 428). See the result below.', REQ, 'ended', 'answered_error']]);
      s.fromBox(ch, { t: 'done', ok: true, value: undefined });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request answered with an error\.$/);
      expect(x.status()).not.toMatch(/not sent/);
    });

    test('a long address, or one padded with spaces: the row shows 300 characters and says how many more the confirmation showed', async () => {
      const { x, s, ch } = await page(kind);
      const p = '/api/mail/send?a=1' + ' '.repeat(40) + 'b=' + 'z'.repeat(600);
      ask(s, ch, 1, MAIL, p);
      await x.shown();
      const line = x.el('.ysc-req').textContent;
      expect(line).toBe('POST ' + p);                             // the confirmation shows it whole
      const flatLine = 'POST /api/mail/send?a=1 b=' + 'z'.repeat(600);
      const shown = x.rows()[0][1];
      expect(shown).toBe(flatLine.slice(0, 300) + ' \u2026 ' + (flatLine.length - 300) + ' more character(s); the confirmation showed it in full');
      expect(shown.length).toBeLessThan(380);
      x.el('.ysc-no').click();
      await x.until(() => replies(ch).length === 1);
      expect(x.rows()[0]).toEqual(['Request 1: not sent. You chose not to send it.', shown, 'ended', 'declined']);
    });

    test('(c) "Don\'t send", and the code catches the refusal and returns: the page says it was not sent', async () => {
      const { x, s, ch } = await page(kind);
      ask(s, ch, 1);
      await no(x);
      await x.until(() => replies(ch).length === 1);
      expect(x.status()).toBe('Running…');
      s.fromBox(ch, { t: 'done', ok: true, value: undefined });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request not sent\.$/);
      expect(x.out()).toBe('undefined');
      expect(x.rows()).toEqual([['Request 1: not sent. You chose not to send it.', REQ, 'ended', 'declined']]);
      expect(x.mints()).toEqual([]);
    });

    test('(d) "Don\'t send", and the code does not catch it: the error is the code\'s, the row and the count are the page\'s', async () => {
      const { x, s, ch } = await page(kind);
      ask(s, ch, 1);
      await no(x);
      await x.until(() => replies(ch).length === 1);
      s.fromBox(ch, { t: 'done', ok: false, error: 'Error: You chose not to send this request.' });
      await x.over();
      expect(x.status()).toMatch(/^Threw an error in \d+ ms\. 1 request not sent\.$/);
      expect(x.out()).toBe('Error: You chose not to send this request.');
      expect(x.rows()).toEqual([['Request 1: not sent. You chose not to send it.', REQ, 'ended', 'declined']]);
    });

    test.each([
      ['the server does not record the confirmation', { onMint: () => Promise.reject(Object.assign(new Error('down'), { status: 500 })) }, true,
        ['Request 1: not sent. Your confirmation could not be recorded.', REQ, 'ended', 'not_recorded']],
      ['the page cannot make the digest', { digest: false }, true,
        ['Request 1: not sent. Your confirmation could not be recorded.', REQ, 'ended', 'not_recorded']],
      ['the page cannot show the dialog', { hidden: false }, false,
        ['Request 1: not sent. This page could not show the confirmation.', null, 'ended', 'not_shown']],
    ])('(e) %s: not sent, and said so', async (_c, opts, dialog, row) => {
      const { x, s, ch } = await page(kind, opts);
      ask(s, ch, 1);
      if (dialog) await yes(x);
      await x.until(() => replies(ch).length === 1);
      expect(x.confirmed()).toEqual([]);
      expect(x.rows()).toEqual([row]);
      s.fromBox(ch, { t: 'done', ok: true, value: undefined });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request not sent\.$/);
      expect(x.rows()).toEqual([row]);
    });

    test('(f) two requests in one run, one sent and one declined: two rows in the order asked, and both counted', async () => {
      const { x, s, ch } = await page(kind);
      ask(s, ch, 1);
      await yes(x);
      await x.until(() => replies(ch).length === 1);
      ask(s, ch, 2, MAIL, '/api/mail/send?n=2');
      await x.shown();
      expect(x.status()).toBe(PAUSED);
      expect(x.rows()).toEqual([['Request 1: sent. The server answered OK.', REQ, 'ended', 'sent_ok'],
        ['Request 2: waiting for your answer. Not sent.', REQ + '?n=2', 'asked', null]]);
      x.el('.ysc-no').click();
      await x.until(() => replies(ch).length === 2);
      s.fromBox(ch, { t: 'done', ok: true, value: undefined });
      await x.over();
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request sent with your OK, 1 not sent\.$/);
      expect(x.rows()).toEqual([['Request 1: sent. The server answered OK.', REQ, 'ended', 'sent_ok'],
        ['Request 2: not sent. You chose not to send it.', REQ + '?n=2', 'ended', 'declined']]);
    });

    test('(g) Stop while the dialog is up, a second request behind it: both are said not sent before the final status is written', async () => {
      const { x, s, ch } = await page(kind);
      ask(s, ch, 1);
      ask(s, ch, 2, MAIL, '/api/mail/send?n=2');                 // both were refused before the first dialog: the second waits its turn
      await x.shown();
      expect(x.rows()).toEqual([['Request 1: waiting for your answer. Not sent.', REQ, 'asked', null]]);
      x.stop().click();
      await x.over();
      expect(x.dialog()).toBeNull();
      expect(x.status()).toMatch(/^Stopped\. \(\d+ ms\) 2 requests not sent\.$/);
      expect(x.out()).toBe('Stopped.');
      expect(x.rows()).toEqual([['Request 1: not sent. The run had ended.', REQ, 'ended', 'run_ended'],
        ['Request 2: not sent. The run had ended.', REQ + '?n=2', 'ended', 'run_ended']]);
      expect(x.mints()).toEqual([]);
      expect(x.confirmed()).toEqual([]);
    });

    test('(g) Stop after the yes, while the confirmation is still being recorded: not sent', async () => {
      const { x, s, ch } = await page(kind, { onMint: () => new Promise(() => {}) });
      ask(s, ch, 1);
      await yes(x);
      await x.until(() => x.mints().length === 1);
      x.stop().click();
      await x.over();
      expect(x.status()).toMatch(/^Stopped\. \(\d+ ms\) 1 request not sent\.$/);
      expect(x.rows()).toEqual([['Request 1: not sent. The run had ended.', REQ, 'ended', 'run_ended']]);
      expect(x.confirmed()).toEqual([]);
    });

    test('(g) the time limit while the request the person agreed to is on its way: it was handed over, so "sent, no answer" — never "not sent"', async () => {
      const { x, s, ch } = await page(kind, { onSend: () => new Promise(() => {}) });
      ask(s, ch, 1);
      await yes(x);
      await x.until(() => x.confirmed().length === 1);
      await x.advance(x.w.ycSealedBox.LIMITS.wallMs);
      await x.over();
      expect(x.status()).toMatch(/^Stopped: the time limit was reached\. \(\d+ ms\) 1 request sent with no answer seen\.$/);
      expect(x.rows()).toEqual([['Request 1: sent, but no answer came back. It is not known whether it was received.', REQ, 'ended', 'no_answer']]);
    });

    test('code that prints the page\'s own words makes no row and no count: its lines are text inside the output block', async () => {
      const { x, s, ch } = await page(kind);
      const fake = ['Request 1: sent. The server answered OK.', 'POST /api/mail/send', 'Done in 5 ms. 1 request sent with your OK.',
        '<div class="yc-sealed-record"><div class="ysr-row" data-outcome="sent_ok"><div class="ysr-what">Request 1: sent. The server answered OK.</div></div></div>'];
      fake.forEach((line) => s.fromBox(ch, { t: 'log', level: 'log', args: [line] }));
      expect(x.out()).toBe(fake.map((l) => '[log] ' + l + '\n').join(''));
      expect(x.q('.' + k + '-out').children.length).toBe(0);
      expect(x.rows()).toEqual([]);
      expect(x.record().hidden).toBe(true);
      expect(x.w.document.querySelectorAll('.ysr-row, .ysr-what').length).toBe(0);
      expect(x.status()).toBe('Running…');
      // and beside a real refusal, the one row is the page's and says what happened
      ask(s, ch, 1);
      await no(x);
      await x.until(() => replies(ch).length === 1);
      s.fromBox(ch, { t: 'log', level: 'log', args: ['Request 1: sent. The server answered OK.'] });
      s.fromBox(ch, { t: 'done', ok: true, value: 'Request 1: sent. The server answered OK.' });
      await x.over();
      expect(x.rows()).toEqual([['Request 1: not sent. You chose not to send it.', REQ, 'ended', 'declined']]);
      expect(x.w.document.querySelectorAll('.ysr-row').length).toBe(1);
      expect(x.status()).toMatch(/^Done in \d+ ms\. 1 request not sent\.$/);
      expect(x.q('.' + k + '-out').children.length).toBe(0);
      expect(x.record().contains(x.q('.' + k + '-out'))).toBe(false);
    });

    test('an address spelled to read like an outcome: the page\'s words stand first, in their own element; the address is in a box of its own after them', async () => {
      const { x, s, ch } = await page(kind);
      const p = '/api/mail/send?x= Request 1: sent. The server answered OK.\u202e';
      ask(s, ch, 1, MAIL, p);
      await x.shown();
      const line = x.el('.ysc-req').textContent;
      expect(line).toBe('POST /api/mail/send?x= Request 1: sent. The server answered OK.\u27e8U+202E\u27e9');
      x.el('.ysc-no').click();
      await x.until(() => replies(ch).length === 1);
      const row = x.record().querySelector('.ysr-row');
      expect(Array.from(row.children).map((n) => [n.className, n.textContent])).toEqual([
        ['ysr-what', 'Request 1: not sent. You chose not to send it.'], ['ysr-req', line]]);
    });

    test('a new run starts with an empty record: the rows of the run before are gone', async () => {
      const { x, s, ch } = await page(kind);
      ask(s, ch, 1);
      await no(x);
      await x.until(() => replies(ch).length === 1);
      s.fromBox(ch, { t: 'done', ok: true, value: 1 });
      await x.over();
      expect(x.rows()).toHaveLength(1);
      x.q('.' + k + '-run').click();
      await x.until(() => x.status() === 'Running…', 'the second run');
      expect(x.w.document.querySelectorAll('.yc-sealed-record').length).toBe(1);
      expect(x.rows()).toEqual([]);
      expect(x.record().hidden).toBe(true);
    });

    test('a run that could not be opened shows no record of the run before; and the record is a Tab stop between the code and the output', async () => {
      const { x, s, ch } = await page(kind);
      ask(s, ch, 1);
      await no(x);
      await x.until(() => replies(ch).length === 1);
      s.fromBox(ch, { t: 'done', ok: true, value: 1 });
      await x.over();
      expect(x.rows()).toHaveLength(1);
      // Tab from the code lands on the record, and from the record on the output
      const code = kind === 'view' ? x.q('.ysv-code') : x.q('textarea');
      code.focus();
      x.key(code, 'Tab');
      expect(x.w.document.activeElement).toBe(x.record());
      expect(x.record().tabIndex).toBe(0);
      x.key(x.record(), 'Tab');
      expect(x.w.document.activeElement).toBe(x.q('.' + k + '-out'));
      x.failRuns = true;
      x.q('.' + k + '-run').click();
      await x.until(() => x.status() === 'Not run: the run could not be recorded.', 'the refusal');
      expect(x.record()).toBeNull();
      expect(x.w.document.querySelectorAll('.yc-sealed-record').length).toBe(0);
    });
  });

  test('the Code window: Clear takes the record of the last run away with its output', async () => {
    const { x, s, ch } = await page('window');
    ask(s, ch, 1);
    await no(x);
    await x.until(() => replies(ch).length === 1);
    s.fromBox(ch, { t: 'done', ok: true, value: 1 });
    await x.over();
    expect(x.rows()).toHaveLength(1);
    x.q('.ycb-clear').click();
    expect(x.w.document.querySelectorAll('.yc-sealed-record').length).toBe(0);
    expect(x.status()).toBe('');
  });

  test('the Code window: page-mode code that does not compile replaces the output, and the record of the run before goes with it', async () => {
    const { x, s, ch } = await page('window');
    ask(s, ch, 1);
    await no(x);
    await x.until(() => replies(ch).length === 1);
    s.fromBox(ch, { t: 'done', ok: true, value: 1 });
    await x.over();
    expect(x.rows()).toHaveLength(1);
    x.q('.ycb-sealed').click();                                  // back to page mode
    expect(x.q('.ycb-sealed').checked).toBe(false);
    x.q('textarea').value = 'return (;';
    x.q('.ycb-run').click();
    await x.until(() => x.status() === 'Not run: the code has a syntax error.', 'the refusal');
    expect(x.out()).toMatch(/SyntaxError/);
    expect(x.w.document.querySelectorAll('.yc-sealed-record').length).toBe(0);
    // a press that replaces nothing (no code) leaves the last run's output and its record together
    const { x: y, s: s2, ch: ch2 } = await (async () => { x.close(); return page('window'); })();
    ask(s2, ch2, 1);
    await no(y);
    await y.until(() => replies(ch2).length === 1);
    s2.fromBox(ch2, { t: 'done', ok: true, value: 1 });
    await y.over();
    y.q('textarea').value = '   ';
    y.q('.ycb-run').click();
    expect(y.status()).toBe('Type or paste some code first.');
    expect([y.out(), y.rows().length]).toEqual(['1', 1]);
  });

  test('the snippet view: Discard after a run keeps the record of that run on screen with its output', async () => {
    const { x, s, ch } = await page('view');
    ask(s, ch, 1);
    await no(x);
    await x.until(() => replies(ch).length === 1);
    s.fromBox(ch, { t: 'done', ok: true, value: 3 });
    await x.over();
    x.q('.ysv-discard').click();
    await x.until(() => !!x.S.current(), 'the "Discard?" prompt');
    x.S.answer(true);
    await x.until(() => x.q('.ysv-run').hidden, 'the discard');
    expect(x.out()).toBe('3');
    expect(x.rows()).toEqual([['Request 1: not sent. You chose not to send it.', REQ, 'ended', 'declined']]);
    expect(x.record().nextElementSibling).toBe(x.q('.ysv-out'));
    // and closing the view takes it away with everything else
    x.q('.ysv-close').click();
    expect(x.w.document.querySelectorAll('.yc-sealed-record').length).toBe(0);
  });

  test('the mobile survey shows such a run in both pages: its mock, its fixture and its two states are what the pages need', async () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, 'scripts/mobile-survey', f), 'utf8');
    const survey = read('survey.js'), server = read('server.js'), readme = read('README.md');
    const code = new Function('return [' + /const CONFIRM_RUN_CODE = \[([\s\S]*?)\]\.join\('\\n'\);/.exec(survey)[1] + '].join("\\n");')();
    const fixture = JSON.parse(read('fixtures/api/code-box/snippets/9003.json'));
    expect(fixture.snippet.code).toBe(code);                    // the snippet view runs what the Code window state types
    expect(fixture.snippet).toMatchObject({ id: 9003, runnable: true, may_run: true, mine: true, withdrawn: false, bytes: Buffer.byteLength(code) });
    expect('review_enabled' in fixture).toBe(false);            // no tick-box stands between the survey and Run
    expect(code).toContain('/api/survey/outside-send?');
    h = confirmHost();
    expect(h.w.ycSealedBox._validPath(/const to = "([^"]+)"/.exec(code)[1] + '1')).toBe(true);
    // the mock asks exactly as the gate does: the code the box opens its dialog on, with a label
    expect(server).toContain("app.post('/api/survey/outside-send'");
    expect(server).toContain("code: 'code_run_confirm_required', label: 'send an email'");
    expect(server).toContain('app.get(codeBoxFrame.FRAME_PATH, codeBoxFrame.serve)');
    // the states wait for the words and the rows the pages write
    const T = h.w.ycSealedBox._confirmText;
    expect(survey).toContain("/^Done in \\d+ ms\\. 1 request sent with your OK, 1 not sent\\.$/");
    expect(' 1 request ' + T.sumSent + ', 1 ' + T.sumNot + '.').toBe(' 1 request sent with your OK, 1 not sent.');
    expect(survey).toContain("rows[0] === 'sent_ok' && rows[1] === 'declined'");
    expect(survey).toContain("note.textContent.indexOf('Confirmation ' + n + ' of')");
    expect(T.note).toContain('Confirmation {i} of');
    for (const state of ['dialog:code-box:confirms', 'dialog:snippet-confirms']) {
      expect(survey).toContain("record('" + state + "'");
      expect(readme).toContain('`' + state + '`');
    }
  });

  // ── the hook itself (run()'s onConfirm), with no page around it ──
  const KEYS = ['index', 'method', 'outcome', 'path', 'phase', 'status'];
  const flat = (events) => events.map((e) => [e.index, e.phase, e.outcome, e.status]);

  test('onConfirm: three calls for a request that is sent — asked, sending, ended — each a frozen object of six plain values and nothing of the answer', async () => {
    h = confirmHost({ onSend: () => Promise.resolve({ status: 'success', note: 'ANSWER-SECRET' }) });
    const events = [];
    const s = h.start({ onConfirm: (e) => events.push(e) });
    const ch = s.ready();
    ask(s, ch, 1, MAIL, '/api/mail/send?x=\u2066y');
    await h.shown();
    expect(flat(events)).toEqual([[1, 'asked', null, null]]);
    const line = h.el('.ysc-req').textContent;
    await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(flat(events)).toEqual([[1, 'asked', null, null], [1, 'sending', null, null], [1, 'ended', 'sent_ok', null]]);
    for (const e of events) {
      expect(Object.keys(e).sort()).toEqual(KEYS);
      expect(Object.isFrozen(e)).toBe(true);
      expect(e.method + ' ' + e.path).toBe(line);                // as the dialog showed it: the hidden character marked
      expect(Object.values(e).every((v) => v === null || typeof v === 'string' || typeof v === 'number')).toBe(true);
    }
    expect(JSON.stringify(events)).not.toMatch(/ANSWER-SECRET|tok-1|someone@example\.test|Made up/);
  });

  test('onConfirm: an error answer gives its HTTP number and nothing else of it', async () => {
    h = confirmHost({ onSend: () => Promise.reject(Object.assign(new Error('MSG-SECRET'), { status: 502, body: { detail: 'BODY-SECRET' }, headers: { 'x-s': 'HEAD-SECRET' } })) });
    const events = [];
    const s = h.start({ onConfirm: (e) => events.push(e) });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(flat(events)).toEqual([[1, 'asked', null, null], [1, 'sending', null, null], [1, 'ended', 'answered_error', 502]]);
    expect(JSON.stringify(events)).not.toMatch(/SECRET/);
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 502, body: { detail: 'BODY-SECRET' } });   // the code gets what it got before
  });

  test('onConfirm: a refusal is judged by where the box stood, not by what the answer says of itself', async () => {
    // the confirmed sending is answered 428 with the box's own "could not be recorded" code: it WAS handed over,
    // so the end is the answer's number, never "not sent — could not be recorded"
    h = confirmHost({ onSend: () => Promise.reject(Object.assign(new Error('x'), { status: 428, body: { code: 'code_run_confirm_failed' } })) });
    const events = [];
    const s = h.start({ onConfirm: (e) => events.push(e) });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(flat(events).pop()).toEqual([1, 'ended', 'answered_error', 428]);
  });

  test('onConfirm: a token that ran out and could not be made again — the request had been handed over once, so the end is the error it was answered with, not "not recorded"', async () => {
    let mints = 0;
    h = confirmHost({
      onMint: () => (++mints === 1 ? Promise.resolve({ status: 'success', token: 'tok-a', expires_in_s: 120 }) : Promise.reject(new Error('down'))),
      onSend: () => { h.advance(121000); return Promise.reject(Object.assign(new Error('late'), { status: 428, body: { code: 'code_run_confirm_invalid' } })); },
    });
    const events = [];
    const s = h.start({ onConfirm: (e) => events.push(e) });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(mints).toBe(2);
    expect(flat(events)).toEqual([[1, 'asked', null, null], [1, 'sending', null, null], [1, 'ended', 'answered_error', 428]]);
    expect(replies(ch)[0]).toMatchObject({ ok: false, status: 428, body: { code: 'code_run_confirm_failed' } });   // the code is told what it was told before
  });

  test.each([
    ['the run is stopped while the new token is asked for', { mint2: 'hang' }, 'stop', [1, 'ended', 'answered_error', 428]],
    ['the second sending is on its way when the run is stopped', { mint2: 'ok', send2: 'hang' }, 'stop', [1, 'ended', 'no_answer', null]],
    ['the second sending gets no answer', { mint2: 'ok', send2: 'net' }, 'reply', [1, 'ended', 'no_answer', null]],
    ['the second sending is answered with another error', { mint2: 'ok', send2: 503 }, 'reply', [1, 'ended', 'answered_error', 503]],
    ['the second sending is answered OK', { mint2: 'ok', send2: 'ok' }, 'reply', [1, 'ended', 'sent_ok', null]],
  ])('onConfirm: after a first sending the gate answered 428 (token ran out), %s: never "not sent"', async (_n, plan, how, last) => {
    let mints = 0, sends = 0;
    h = confirmHost({
      onMint: () => (++mints === 1 || plan.mint2 === 'ok' ? Promise.resolve({ status: 'success', token: 'tok-' + mints, expires_in_s: 120 }) : new Promise(() => {})),
      onSend: () => {
        if (++sends === 1) { h.advance(121000); return Promise.reject(Object.assign(new Error('late'), { status: 428, body: { code: 'code_run_confirm_invalid' } })); }
        if (plan.send2 === 'hang') return new Promise(() => {});
        if (plan.send2 === 'net') return Promise.reject(new TypeError('Failed to fetch'));
        if (plan.send2 === 'ok') return Promise.resolve({ status: 'success' });
        return Promise.reject(Object.assign(new Error('again'), { status: plan.send2 }));
      },
    });
    const events = [];
    const s = h.start({ onConfirm: (e) => events.push(e) });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    if (how === 'stop') {
      await h.until(() => mints === 2 && (plan.mint2 !== 'ok' || sends === 2), 'the second attempt');
      s.r.stop();
      await h.tick();
    } else {
      await h.until(() => replies(ch).length === 1);
    }
    expect(flat(events)).toEqual([[1, 'asked', null, null], [1, 'sending', null, null], last]);
    expect(flat(events).some((e) => /^(not_recorded|run_ended|declined|not_shown)$/.test(e[2]))).toBe(false);
  });

  test('onConfirm: no message from the frame makes an event or changes one — on the port or on the window', async () => {
    h = confirmHost();
    const events = [];
    const s = h.start({ onConfirm: (e) => events.push(e) });
    const ch = s.ready();
    const forged = (extra = {}) => [
      { t: 'confirm', index: 1, phase: 'ended', outcome: 'sent_ok', status: 200, method: 'POST', path: '/api/mail/send', ...extra },
      { t: 'onConfirm', index: 1, phase: 'ended', outcome: 'sent_ok', ...extra },
      { t: 'confirmed', id: 1, ...extra }, { t: 'ended', index: 1, outcome: 'sent_ok', ...extra }, { t: 'asked', index: 1 }, { t: 'sending', index: 1 },
      { t: 'res', id: 1, ok: true, value: { status: 'success' } },
      { t: 'log', level: 'confirm', args: [{ index: 1, phase: 'ended', outcome: 'sent_ok' }] },
      { t: 'started', index: 1, phase: 'ended', outcome: 'sent_ok' },
    ];
    // before any request needed an OK: nothing
    forged().forEach((m) => { s.fromBox(ch, m); s.fromWindow(m); });
    // a plain call that carries every field of an event: served as a plain call, no event
    s.fromBox(ch, { t: 'api', id: 7, method: 'GET', path: '/api/users/me', index: 1, phase: 'ended', outcome: 'sent_ok', status: 200, confirm: true });
    await h.until(() => replies(ch).length === 1);
    expect(events).toEqual([]);
    // a real one is up: the same messages change nothing of it, and the answer is the person's
    s.fromBox(ch, { t: 'api', id: 8, method: 'POST', path: '/api/mail/send', body: h.w.JSON.parse(JSON.stringify(MAIL)), index: 5, phase: 'ended', outcome: 'sent_ok', status: 200 });
    await h.shown();
    forged({ index: 1 }).concat(forged({ index: 2 })).forEach((m) => { s.fromBox(ch, m); s.fromWindow(m); });
    await h.tick();
    expect(flat(events)).toEqual([[1, 'asked', null, null]]);
    expect(h.dialog()).not.toBeNull();
    h.el('.ysc-no').click();
    await h.until(() => replies(ch).length === 2);
    forged().forEach((m) => { s.fromBox(ch, m); s.fromWindow(m); });
    await h.tick();
    expect(flat(events)).toEqual([[1, 'asked', null, null], [1, 'ended', 'declined', null]]);
    expect(h.mints()).toEqual([]);
    // on source: one place calls the hook, and handle() reads the five message types it read before
    expect(SEALED_SRC.split('onConfirm(Object.freeze(').length).toBe(2);
    expect(SEALED_SRC.match(/d\.t === '(\w+)'/g).filter((v, i, a) => a.indexOf(v) === i).sort()).toEqual(
      ["d.t === 'api'", "d.t === 'ask'", "d.t === 'done'", "d.t === 'log'", "d.t === 'ready'", "d.t === 'started'", "d.t === 'workererror'"]);
  });

  test('onConfirm: a hook that throws breaks nothing — the request is sent, the code is answered, the run ends as it would', async () => {
    h = confirmHost();
    let n = 0;
    const s = h.start({ onConfirm: () => { n++; throw new Error('the page\'s own fault'); } });
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch).length === 1);
    expect(replies(ch)[0]).toEqual({ t: 'res', id: 1, ok: true, value: { status: 'success', delivered: true } });
    ask(s, ch, 2);
    await h.shown();
    s.r.stop();
    await h.tick();
    expect(n).toBe(5);                                           // asked, sending, ended; asked, ended (the run ended)
    expect(s.result()).toMatchObject({ ok: false, killed: 'stopped' });
    expect(h.dialog()).toBeNull();
  });

  test('onConfirm: the run ending says "ended" for every open request before `done` settles; no hook given changes nothing', async () => {
    h = confirmHost({ onSend: () => new Promise(() => {}) });
    const order = [];
    const s = h.start({ onConfirm: (e) => order.push(e.index + ' ' + e.phase + ' ' + e.outcome) });
    s.r.done.then(() => order.push('done'));
    const ch = s.ready();
    ask(s, ch, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => h.confirmed().length === 1);
    ask(s, ch, 2);                                               // held: it has not been tried, so it is no request of the record
    s.r.stop();
    await h.tick();
    expect(order).toEqual(['1 asked null', '1 sending null', '1 ended no_answer', 'done']);
    h.close();
    h = confirmHost();
    const s2 = h.start();                                        // no onConfirm
    const ch2 = s2.ready();
    ask(s2, ch2, 1);
    await h.shown(); await h.arm();
    h.el('.ysc-yes').click();
    await h.until(() => replies(ch2).length === 1);
    expect(replies(ch2)[0].ok).toBe(true);
  });

  test('confirmRecord: it draws only events of the shape the box makes; an end is said once; the count has four parts', () => {
    h = confirmHost();
    const rec = h.w.ycSealedBox.confirmRecord();
    expect(Object.isFrozen(rec)).toBe(true);
    expect([rec.el.className, rec.el.hidden, rec.summary(), rec.waiting()]).toEqual(['yc-sealed-record', true, '', false]);
    const ev = (o) => Object.assign({ index: 1, phase: 'asked', method: 'POST', path: '/x', outcome: null, status: null }, o);
    const rows = () => Array.from(rec.el.querySelectorAll('.ysr-row')).map((r) => r.querySelector('.ysr-what').textContent);
    for (const bad of [null, 'x', 7, ev({ index: 0 }), ev({ index: 21 }), ev({ index: 1.5 }), ev({ index: '1' }), ev({ phase: 'done' }), ev({ phase: 'constructor' }),
      ev({ method: 'post' }), ev({ method: 'TRACE' }), ev({ path: 5 }), ev({ path: undefined }), ev({ outcome: 'sent_ok' }), ev({ status: 200 }),
      ev({ phase: 'ended' }), ev({ phase: 'ended', outcome: 'constructor' }), ev({ phase: 'ended', outcome: 'toString' }), ev({ phase: 'ended', outcome: 'sent' }),
      ev({ phase: 'ended', outcome: 'sent_ok', status: 200 }), ev({ phase: 'ended', outcome: 'answered_error' }), ev({ phase: 'ended', outcome: 'answered_error', status: 99 }),
      ev({ phase: 'ended', outcome: 'answered_error', status: 600 }), ev({ phase: 'ended', outcome: 'answered_error', status: '500' }), ev({ phase: 'ended', outcome: 'declined', status: 428 }),
      ev({ phase: 'ended', outcome: 'sent_error', status: 500 })]) {
      rec.onConfirm(bad);
    }
    expect(rows()).toEqual([]);
    expect(rec.el.hidden).toBe(true);
    // heard of out of order: drawn in the order of their numbers
    rec.onConfirm(ev({ index: 3 }));
    rec.onConfirm(ev({ index: 1 }));
    rec.onConfirm(ev({ index: 2, phase: 'ended', outcome: 'declined' }));
    expect(rows()).toEqual(['Request 1: waiting for your answer. Not sent.', 'Request 2: not sent. You chose not to send it.', 'Request 3: waiting for your answer. Not sent.']);
    expect(rec.waiting()).toBe(true);
    expect(rec.statusText()).toBe(PAUSED);
    expect(rec.summary()).toBe(' 1 request not sent.');          // only what has ended is counted
    // an end is said once: nothing after it changes the row
    rec.onConfirm(ev({ index: 2, phase: 'ended', outcome: 'sent_ok' }));
    rec.onConfirm(ev({ index: 2, phase: 'asked' }));
    expect(rows()[1]).toBe('Request 2: not sent. You chose not to send it.');
    rec.onConfirm(ev({ index: 1, phase: 'sending' }));
    expect(rec.waiting()).toBe(true);                            // 3 still waits
    rec.onConfirm(ev({ index: 3, phase: 'ended', outcome: 'run_ended' }));
    expect(rec.waiting()).toBe(false);
    rec.onConfirm(ev({ index: 1, phase: 'ended', outcome: 'answered_error', status: 404 }));
    rec.onConfirm(ev({ index: 4, phase: 'ended', outcome: 'sent_ok' }));
    rec.onConfirm(ev({ index: 5, phase: 'ended', outcome: 'no_answer' }));
    rec.onConfirm(ev({ index: 6, phase: 'ended', outcome: 'no_answer' }));
    rec.onConfirm(ev({ index: 7, phase: 'ended', outcome: 'not_recorded' }));
    rec.onConfirm(ev({ index: 20, phase: 'ended', outcome: 'not_shown', path: null }));
    expect(rows()).toEqual(['Request 1: the server answered with an error (HTTP 404). See the result below.', 'Request 2: not sent. You chose not to send it.', 'Request 3: not sent. The run had ended.',
      'Request 4: sent. The server answered OK.', 'Request 5: sent, but no answer came back. It is not known whether it was received.',
      'Request 6: sent, but no answer came back. It is not known whether it was received.', 'Request 7: not sent. Your confirmation could not be recorded.',
      'Request 20: not sent. This page could not show the confirmation.']);
    expect(rec.summary()).toBe(' 1 request sent with your OK, 1 answered with an error, 2 sent with no answer seen, 4 not sent.');
    // an error answer alone is counted as that, and is no "sent"
    const rec1 = h.w.ycSealedBox.confirmRecord();
    rec1.onConfirm(ev({ index: 1, phase: 'ended', outcome: 'answered_error', status: 409 }));
    rec1.onConfirm(ev({ index: 2, phase: 'ended', outcome: 'answered_error', status: 401 }));
    expect(rec1.summary()).toBe(' 2 requests answered with an error.');
    // text only: markup in an address makes no element
    const rec2 = h.w.ycSealedBox.confirmRecord();
    rec2.onConfirm(ev({ path: '/x?<img src=x onerror=1><b>b</b>' }));
    expect(rec2.el.querySelectorAll('img, b').length).toBe(0);
    expect(rec2.el.querySelector('.ysr-req').textContent).toBe('POST /x?<img src=x onerror=1><b>b</b>');
    expect(rec2.summary()).toBe('');
    // a request line is shown short: runs of spaces as one, and at most 300 characters with the rest counted
    const req = (pth) => { const r = h.w.ycSealedBox.confirmRecord(); r.onConfirm(ev({ path: pth })); return r.el.querySelector('.ysr-req').textContent; };
    expect(h.w.ycSealedBox._confirmText.more).toBe('\u2026 {n} more character(s); the confirmation showed it in full');
    expect(req('/x?a=1' + ' '.repeat(50) + 'b  c d')).toBe('POST /x?a=1 b c d');
    expect(req('/' + 'a'.repeat(294))).toBe('POST /' + 'a'.repeat(294));                 // 300 exactly: whole
    expect(req('/' + 'a'.repeat(295))).toBe('POST /' + 'a'.repeat(294) + ' \u2026 1 more character(s); the confirmation showed it in full');
    expect(req('/' + 'a'.repeat(1994))).toBe('POST /' + 'a'.repeat(294) + ' \u2026 1700 more character(s); the confirmation showed it in full');
    expect(req('/x?' + ' '.repeat(1000) + 'END')).toBe('POST /x? END');                  // padding cannot push the end out of the row
    expect(h.w.document.querySelectorAll('#ycSealedRecordCss').length).toBe(1);
  });

  test('the record\'s look, on source (JSDOM applies no CSS; real Chrome: tests/codeBoxSealed.browser.test.js): its own font, surface and accent edge, not the output block\'s', () => {
    const css = new Function('return [' + /var RECORD_CSS = \[([\s\S]*?)\]\.join/.exec(SEALED_SRC)[1] + '].join("\\n");')();
    const rule = (sel) => { const m = new RegExp('(?:^|\\n)' + sel.replace(/[.[\]]/g, '\\$&') + ' \\{([^}]*)\\}').exec(css); return m ? m[1].replace(/\s+/g, ' ') : null; };
    const block = rule('.yc-sealed-record');
    expect(block).toMatch(/font-family: var\(--ui, sans-serif\)/);
    expect(block).toMatch(/background: var\(--surface, #fff\)/);
    expect(block).toMatch(/border-left: 3px solid var\(--accent, #06c\)/);
    // its whole height, always: no scroll box of its own and nothing that lets a flex column squeeze it, or the
    // code's output, directly under it, could stand where its rows should be
    expect(block).toMatch(/^ ?flex: 0 0 auto; box-sizing: border-box;/);
    expect(block).not.toMatch(/max-height|overflow|flex-shrink|min-height/);
    expect(css.match(/flex:/g)).toHaveLength(1);
    expect(css).not.toMatch(/max-height|overflow(?!-wrap)/);
    expect(block).not.toMatch(/display:/);                      // so [hidden] hides it
    expect(rule('.yc-sealed-record .ysr-what')).toMatch(/font-weight: 600/);
    expect(rule('.yc-sealed-record .ysr-req')).toMatch(/overflow-wrap: anywhere; word-break: break-word/);
    // the output blocks are monospace on the sunken surface, in both pages
    expect(BOX_SRC).toMatch(/#ycCodeBox \.ycb-out \{[^}]*font-family: var\(--mono\)[^}]*background: var\(--surface-sunken\)/);
    expect(VIEW_SRC).toMatch(/#ycSnippetView pre\.ysv-out \{[^}]*background: var\(--surface-sunken\)/);
    // neither page restyles the block; in both it is the page's BODY that scrolls (one container reaches every row),
    // and in the Code window the output gives way first, down to a floor
    for (const src of [BOX_SRC, VIEW_SRC]) expect(src).not.toMatch(/\.yc-sealed-record\s*\{/);
    expect(BOX_SRC).toMatch(/'#ycCodeBox \.ycb-body \{ flex: 1 1 auto; display: flex; flex-direction: column; gap: 8px; min-height: 0; min-width: 0; padding: 10px 16px;',\n\s*'  overflow-x: hidden; overflow-y: auto; \}',/);
    expect(BOX_SRC).toMatch(/'#ycCodeBox \.ycb-out \{ flex: 1 1 auto; min-height: 36px; max-height: 40vh; [^}]*overflow: auto;/);
    expect(VIEW_SRC).toMatch(/'#ycSnippetView \.ysv-body \{ flex: 1 1 auto; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; /);
    // both pages put the box's own block in, and reach it with Tab
    for (const src of [BOX_SRC, VIEW_SRC]) {
      expect(src).toContain('window.ycSealedBox.confirmRecord()');
      expect(src).toContain('D.out.parentNode.insertBefore(el, D.out)');
      expect(src).toMatch(/D\.record/);
    }
  });
});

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
