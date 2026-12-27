// tests/codeRunGate.test.js
//
// lib/codeRunGate.js on the REAL pieces: every routes/*.js mounted as server.js
// mounts them, the real middleware in front, the real staff gates
// (lib/auth.jwtOrApiKey.js, lib/auth.requireAuth.js) verifying real signed
// tokens, the real route catalog deciding the route's class. Only the database
// is a stub: it records what the audit logger writes and answers the run-row
// lookup from a table the test fills. The lookup's own SQL predicates (whose
// run, sealed, live, not finished, not expired) are proven on a real engine in
// tests/codeBox.mysql.test.js — this file proves the WIRING and every refusal
// that needs no engine.

'use strict';

process.env.JWT_SECRET = 'code-run-gate-test-secret';
process.env.JWT_VERSION = '1';
delete process.env.SU_STEPUP;

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const gate = require('../lib/codeRunGate');
const rules = require('../lib/codeRunRules');

const HEADER = 'X-YC-Code-Run';

function makeDb() {
  const db = {
    audit: [],          // jwt_api_audit_log rows, in order
    runs: new Map(),    // run id -> user id of a LIVE SEALED run
    lookups: [],        // params of every run-row lookup
    opened: new Map(),  // run id -> when its row was written (unix seconds); a minute ago when absent
    failLookup: false,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO jwt_api_audit_log/.test(s)) {
        const [route, method, headers, , , , , auth_type, username, auth_status] = params;
        db.audit.push({ route, method, headers: JSON.parse(headers), auth_type, username, auth_status });
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT id, UNIX_TIMESTAMP\(created_at\) AS opened_at FROM admin_audit_log WHERE id = \?/.test(s)) {
        db.lookups.push(params);
        if (db.failLookup) throw new Error('db down');
        const [runId, tool, userId] = params;
        // mysql2 hands UNIX_TIMESTAMP of a TIMESTAMP column back as a number
        return [tool === 'code_box' && db.runs.get(runId) === userId ? [{ id: runId, opened_at: db.opened.has(runId) ? db.opened.get(runId) : Math.floor(Date.now() / 1000) - 60 }] : []];
      }
      if (/^SELECT \* FROM users WHERE user = \?/.test(s)) return [[{ user: params[0], username: 'u' + params[0], user_fname: 'A', user_lname: 'B' }]];
      if (/^(INSERT|UPDATE|DELETE)/.test(s)) return [{ insertId: 1, affectedRows: 1 }];
      return [[]];
    },
  };
  return db;
}

function token({ sub = 2, username = 'staff2', roles = ['staff'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra },
    process.env.JWT_SECRET, { expiresIn: '1h' });
}

let server, base, db;
const settle = () => new Promise((r) => setTimeout(r, 25));   // the audit insert is fire-and-forget

/** One request. `headers` may hold an ARRAY value: node sends the header twice. */
function call(method, url, headers = {}, body) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, {
      method,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = data; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(payload || undefined);
  });
}
const bearer = (opts) => ({ Authorization: 'Bearer ' + token(opts) });
const tag = (id) => ({ [HEADER]: String(id) });
const REFUSED = (rule, message = rules.FIXED) => ({ status: 403, body: { error: message, code: 'code_run_refused', rule } });

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(gate.middleware());
  const dir = path.join(ROOT, 'routes');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) app.use(require(path.join(dir, f)));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = 'http://127.0.0.1:' + server.address().port;
}, 60000);
afterAll(async () => { if (server) await new Promise((r) => server.close(r)); });
beforeEach(() => { db = makeDb(); db.runs.set(41, 2); });

describe('server.js mounts the gate where no route can be reached around it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  test('once, after req.db is attached and before the route loop', () => {
    const mount = 'app.use(require("./lib/codeRunGate").middleware());';
    expect(src.split(mount)).toHaveLength(2);
    const at = src.indexOf(mount);
    expect(at).toBeGreaterThan(src.indexOf('req.db = tenantDb.getDb(req.tenant);'));
    expect(src.indexOf('req.db = tenantDb.getDb(req.tenant);')).toBeGreaterThan(-1);
    expect(at).toBeLessThan(src.indexOf('fs.readdirSync(routesPath).forEach'));
    expect(src.indexOf('fs.readdirSync(routesPath).forEach')).toBeGreaterThan(-1);
  });
});

describe('an untagged request is not touched', () => {
  test('a staff route answers as it always did; no run lookup is made', async () => {
    const r = await call('GET', '/api/users/me', bearer());
    await settle();
    expect(r.status).toBe(200);
    expect(db.lookups).toEqual([]);
    expect(db.audit.map((a) => a.auth_status)).toEqual(['authorized']);
  });
  test('the sealed frame is served with every route file mounted (no earlier route takes its path), with no login', async () => {
    const r = await new Promise((resolve, reject) => {
      http.get(base + '/code-box/frame', (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, csp: res.headers['content-security-policy'] })); }).on('error', reject);
    });
    expect(r).toEqual({ status: 200, csp: require('../lib/codeBoxFrame').FRAME.csp });
    expect(db.audit).toEqual([]);
  });
  test('a never-allowed route is still reachable without the tag (the list is about runs, not people)', async () => {
    const r = await call('GET', '/auth/validate', bearer());
    expect(r.status).toBe(200);
  });
});

describe('a tagged request that may go on', () => {
  test('jwtOrApiKey route: answered, and its ONE audit row names the run', async () => {
    const r = await call('GET', '/api/users/me', { ...bearer(), ...tag(41) });
    await settle();
    expect(r.status).toBe(200);
    expect(db.lookups).toEqual([[41, 'code_box', 2]]);
    expect(db.audit).toHaveLength(1);
    expect(db.audit[0]).toMatchObject({ route: '/api/users/me', method: 'GET', auth_type: 'jwt', username: 'staff2', auth_status: 'authorized' });
    expect(db.audit[0].headers['x-yc-code-run']).toBe('41');
  });

  test('requireAuth route: the same question is asked by the other staff gate', async () => {
    const r = await call('GET', '/api/closed-days', { ...bearer(), ...tag(41) });
    await settle();
    expect([401, 403]).not.toContain(r.status);
    expect(db.lookups).toEqual([[41, 'code_box', 2]]);
    expect(db.audit.map((a) => [a.auth_status, a.headers['x-yc-code-run']])).toEqual([['authorized', '41']]);
  });

  test('a superuser tool stays open to a run: the request reaches the password step-up unchanged', async () => {
    db.runs.set(77, 6);
    const r = await call('POST', '/admin/db/saved-queries', { ...bearer({ sub: 6, username: 'su6', roles: ['su'] }), ...tag(77) }, { name: 'n', query: 'SELECT 1' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('elevation_required');
    expect(db.lookups).toEqual([[77, 'code_box', 6]]);
  });
  test('the database console is asked about (S2c, one of the owner\'s three stated exceptions): it is asked to be confirmed before the step-up is even looked at', async () => {
    db.runs.set(77, 6);
    const r = await call('POST', '/admin/db/query', { ...bearer({ sub: 6, username: 'su6', roles: ['su'] }), ...tag(77) }, { query: 'SELECT 1' });
    expect(r).toEqual({ status: 428, body: { error: rules.CONFIRM_NEEDED, code: 'code_run_confirm_required', label: 'run SQL in the database console' } });
  });

  // The settings route's own check on req.codeRun (lib/codeRunSettings.js), reached through the REAL gate: the mark
  // the route reads is the one judge() sets. Its matrix is tests/appSettingsCodeRun.test.js.
  test('the settings route refuses a run a setting that guards AI and code; untagged, or for an ordinary key, that check says nothing', async () => {
    db.runs.set(77, 6);
    const su = bearer({ sub: 6, username: 'su6', roles: ['su'] });
    const refusal = { status: 403, body: { status: 'error', message: 'Code that is running cannot change this setting.' } };
    expect(await call('PUT', '/api/app-settings/casey_snippet_review', { ...su, ...tag(77) }, { value: '0' })).toEqual(refusal);
    expect(await call('PUT', '/api/app-settings/CUSTOM_CODE_CHILD_PROCESS', { ...su, ...tag(77) }, { value: '0' })).toEqual(refusal);
    expect(await call('POST', '/api/app-settings/alert_recipients/restore', { ...su, ...tag(77) }, { version_id: 1 })).toEqual(refusal);
    expect(await call('POST', '/api/app-settings', { ...su, ...tag(77) }, { key: 'casey_new_switch', value: '0' })).toEqual(refusal);
    expect(db.lookups).toEqual([[77, 'code_box', 6], [77, 'code_box', 6], [77, 'code_box', 6], [77, 'code_box', 6]]);
    // the same PUT with no tag, and a tagged PUT of an ordinary key, go on to the route's own work (this stub has no
    // transaction to give it, so it ends in the route's 500 — not in that refusal)
    for (const [url, headers] of [['/api/app-settings/casey_snippet_review', su], ['/api/app-settings/firm_name', { ...su, ...tag(77) }]]) {
      const r = await call('PUT', url, headers, { value: '0' });
      expect([url, r.status, r.body.message]).toEqual([url, 500, 'Settings request failed']);
    }
  });

  test('a token that does not verify gets the staff gate\'s own 401 (the shell\'s re-login path), not a 403', async () => {
    const r = await call('GET', '/api/users/me', { Authorization: 'Bearer not-a-token', ...tag(41) });
    expect(r).toEqual({ status: 401, body: { error: 'Invalid token or API key' } });
    expect(db.lookups).toEqual([]);
    const none = await call('GET', '/api/users/me', tag(41));
    expect(none).toEqual({ status: 401, body: { error: 'Unauthorized' } });
  });
});

describe('the run a tag names', () => {
  test.each([
    ['jwtOrApiKey', '/api/users/me'],
    ['requireAuth', '/api/closed-days'],
  ])('%s: another user\'s run, an unknown id: 403, the handler never runs, the refusal is logged', async (_gate, url) => {
    db.runs.set(50, 3);
    for (const id of [50, 999]) {
      const r = await call('GET', url, { ...bearer(), ...tag(id) });
      expect(r).toEqual(REFUSED('run', gate.NOT_A_RUN));
    }
    await settle();
    expect(db.lookups).toEqual([[50, 'code_box', 2], [999, 'code_box', 2]]);
    expect(db.audit.map((a) => [a.auth_status, a.username])).toEqual([['code_run_refused', 'staff2'], ['code_run_refused', 'staff2']]);
  });

  test('the lookup is asked with the VERIFIED token\'s user, whatever else the request says', async () => {
    db.runs.set(50, 3);
    const r = await call('GET', '/api/users/me?user=3&userId=3', { ...bearer({ sub: 2 }), ...tag(50), 'X-User-Id': '3' });
    expect(r.status).toBe(403);
    expect(db.lookups).toEqual([[50, 'code_box', 2]]);
  });

  test('a database fault while reading the run row: 500, the call does not go on', async () => {
    db.failLookup = true;
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('GET', '/api/users/me', { ...bearer(), ...tag(41) });
    err.mockRestore();
    expect(r).toEqual({ status: 500, body: { error: 'The code run could not be checked.' } });
  });

  test('a View-as token is refused before any lookup', async () => {
    const viewAs = bearer({ extra: { view_as: true, view_as_mode: 'live', act: { sub: '6', username: 'it' } } });
    expect(await call('GET', '/api/users/me', { ...viewAs, ...tag(41) })).toEqual(REFUSED('view-as'));
    expect(db.lookups).toEqual([]);
  });
});

describe('the tag itself is text before it is a SQL parameter', () => {
  test.each([
    ['empty', ''], ['zero', '0'], ['a leading zero', '041'], ['a sign', '-41'], ['a plus', '+41'], ['a decimal', '41.0'],
    ['an exponent', '4e1'], ['hex', '0x29'], ['a space inside', '4 1'], ['a list', '41,41'], ['JSON', '[41]'], ['an object', '{"id":41}'],
    ['a word', 'null'], ['SQL', '41 OR 1=1'], ['too long', '1'.repeat(17)],
  ])('%s: refused, no lookup', async (_what, value) => {
    const r = await call('GET', '/api/users/me', { ...bearer(), [HEADER]: value });
    expect(r).toEqual(REFUSED('tag', gate.NOT_A_RUN));
    expect(db.lookups).toEqual([]);
  });

  test('the header sent twice (node joins the two values): refused', async () => {
    const r = await call('GET', '/api/users/me', { ...bearer(), [HEADER]: ['41', '41'] });
    expect(r).toEqual(REFUSED('tag', gate.NOT_A_RUN));
    expect(db.lookups).toEqual([]);
  });

  test('a header value that is not a string at all (an array): refused by the middleware itself', () => {
    const mw = gate.middleware();
    for (const value of [['41'], [41], 41, { id: 41 }, null, undefined, true]) {
      const out = {};
      const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, on() {} };
      let went = false;
      mw({ headers: { 'x-yc-code-run': value }, method: 'GET', path: '/api/users/me', baseUrl: '', db: makeDb(), app: null }, res, () => { went = true; });
      expect([went, out.status, out.body && out.body.rule]).toEqual([false, 403, 'tag']);
    }
  });
});

describe('routes a tagged request never reaches', () => {
  test.each([
    ['GET', '/auth/validate', 'sign-in'],
    ['POST', '/api/auth/change-password', 'own-account'],
    ['POST', '/admin/elevate', 'step-up'],
    ['POST', '/api/impersonation/mode', 'view-as'],
    ['POST', '/api/code-box/runs', 'code-runs'],
    ['POST', '/api/code-box/runs/41/finish', 'code-runs'],
    ['GET', '/api/code-box/snippets/5', 'code-runs'],
    ['POST', '/api/code-box/snippets/5/withdraw', 'code-runs'],
    ['GET', '/api/readonly-keys', 'keys'],
    ['POST', '/API/Auth/Change-Password/', 'own-account'],
    ['GET', '/%61uth/validate', 'sign-in'],
    ['GET', '/api/users%2Fme', 'path'],
    ['GET', '/api//users/me', 'path'],
  ])('%s %s: refused (%s) before the route, with a live run and a good token', async (method, url, rule) => {
    const r = await call(method, url, { ...bearer(), ...tag(41) }, method === 'GET' ? undefined : {});
    await settle();
    expect(r).toEqual(REFUSED(rule));
    expect(db.lookups).toEqual([]);
    expect(db.audit.map((a) => a.auth_status)).toEqual(['code_run_refused']);
    expect(db.audit[0].headers['x-yc-code-run']).toBe('41');
  });

  test('a query string does not hide a listed route, and is not what the rule reads', async () => {
    expect(await call('GET', '/auth/validate?x=/api/users/me', { ...bearer(), ...tag(41) })).toEqual(REFUSED('sign-in'));
    const ok = await call('GET', '/api/users/me?next=/auth/validate', { ...bearer(), ...tag(41) });
    expect(ok.status).toBe(200);
  });

  test.each([
    ['a public route', 'GET', '/api/version'],
    ['a public route that takes writes', 'POST', '/hooks/some-slug'],
    ['a session-key route', 'GET', '/api/readonly/whoami'],
    ['a portal route', 'GET', '/api/portal/me'],
    ['a path with no route', 'GET', '/api/no-such-route-here'],
  ])('%s: refused (route-class), though the token is good and the run is live', async (_what, method, url) => {
    const r = await call(method, url, { ...bearer(), ...tag(41) }, method === 'GET' ? undefined : {});
    expect(r).toEqual(REFUSED('route-class'));
    expect(db.lookups).toEqual([]);
  });

  test('a machine key beside the tag: refused, on a route that would take the key', async () => {
    const fc = require('../lib/firmConfig');
    const spy = jest.spyOn(fc, 'cfg').mockImplementation((k) => (k === 'internal_api_key' ? 'internal-test-key' : null));
    try {
      expect((await call('GET', '/api/users', { 'x-api-key': 'internal-test-key' })).status).not.toBe(401);   // the key works untagged
      expect(await call('GET', '/api/users', { 'x-api-key': 'internal-test-key', ...tag(41) })).toEqual(REFUSED('key'));
      expect(await call('GET', '/api/users', { 'x-api-key': 'internal-test-key', ...bearer(), ...tag(41) })).toEqual(REFUSED('key'));
      expect(await call('GET', '/api/users/me', { 'X-Readonly-Api-Key': 'ycro_x', ...bearer(), ...tag(41) })).toEqual(REFUSED('key'));
    } finally { spy.mockRestore(); }
    expect(db.lookups).toEqual([]);
  });
});

describe('judge() fails closed without the middleware', () => {
  test('a staff gate that sees the header on an app with no middleware refuses', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/api.users'));
    app.use(require('../routes/api.closedDays'));
    const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const keep = base;
    base = 'http://127.0.0.1:' + s.address().port;
    try {
      expect(await call('GET', '/api/users/me', { ...bearer(), ...tag(41) })).toEqual(REFUSED('tag', gate.NOT_A_RUN));
      expect(await call('GET', '/api/closed-days', { ...bearer(), ...tag(41) })).toEqual(REFUSED('tag', gate.NOT_A_RUN));
      expect((await call('GET', '/api/users/me', bearer())).status).toBe(200);
    } finally {
      base = keep;
      await new Promise((r) => s.close(r));
    }
    expect(db.lookups).toEqual([]);
  });

  test('a vouched tag that no longer matches the header is refused', async () => {
    const out = {};
    const res = { headersSent: false, status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    const req = { headers: { 'x-yc-code-run': '42' }, _codeRunTag: { id: 41 }, db, method: 'GET', originalUrl: '/x', query: {}, body: {} };
    expect(await gate.judge(req, res, { sub: 2, username: 'staff2' }, () => {})).toBe(false);
    expect(out.status).toBe(403);
    expect(db.lookups).toEqual([]);
  });

  test.each([[undefined], [null], [0], [-1], [1.5], ['abc'], [[2]], [{ id: 2 }]])('a token whose sub is %p names no run', async (sub) => {
    const out = {};
    const res = { headersSent: false, status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    const req = { headers: { 'x-yc-code-run': '41' }, _codeRunTag: { id: 41 }, db, method: 'GET', originalUrl: '/x', query: {}, body: {} };
    expect(await gate.judge(req, res, { sub, username: 'x' }, () => {})).toBe(false);
    expect([out.status, out.body.rule]).toEqual([403, 'run']);
    expect(db.lookups).toEqual([]);
  });

  test('an AI connection\'s token is refused', async () => {
    const { isGrantPayload } = require('../lib/mcpGrantRule');
    const src = fs.readFileSync(path.join(ROOT, 'lib/mcpGrantRule.js'), 'utf8');
    const claim = src.match(/const CLAIM = '([^']+)'/)[1];
    const payload = { sub: 2, username: 'staff2', [claim]: { id: 1, levels: [] } };
    expect(isGrantPayload(payload)).toBe(true);
    const out = {};
    const res = { headersSent: false, status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    const req = { headers: { 'x-yc-code-run': '41' }, _codeRunTag: { id: 41 }, db, method: 'GET', originalUrl: '/x', query: {}, body: {} };
    expect(await gate.judge(req, res, payload, () => {})).toBe(false);
    expect(out.body.rule).toBe('ai-connector');
    expect(db.lookups).toEqual([]);
  });
});

describe('every route a tagged request can reach is behind a gate that judges the run', () => {
  // [method, route path, a concrete path]
  const DYNAMIC = [
    ['PUT', '/api/app-settings/:key', '/api/app-settings/firm_name'],
    ['GET', '/api/app-settings/:key/history', '/api/app-settings/firm_name/history'],
    ['POST', '/api/app-settings/:key/restore', '/api/app-settings/firm_name/restore'],
    ['PUT', '/api/ui-config', '/api/ui-config'],
  ];
  test.each(DYNAMIC)('%s %s: its route-local gate hands a staff token to a gate that judges', async (method, _route, url) => {
    const r = await call(method, url, { ...bearer(), ...tag(999) }, method === 'GET' ? undefined : {});
    expect(r).toEqual(REFUSED('run', gate.NOT_A_RUN));
    expect(db.lookups).toEqual([[999, 'code_box', 2]]);
  });

  // Found by walking the mounted routers, not from a list: the question asked of each
  // gate is the one the middleware asks (gate.gateJudges), not the gate's name.
  test('each staff-class route holds a gate that carries the mark, or one of the named route-local gates', () => {
    const catalog = require('../lib/routeCatalog');
    const layers = catalog.listRouteLayers(catalog.appFromRoutes());
    const reachable = layers.filter((l) => gate.STAFF_CLASSES.has(catalog.classifyChain(l.middlewares).authClass));
    expect(reachable.length).toBeGreaterThan(300);
    expect([...gate.STAFF_CLASSES].sort()).toEqual(['staff', 'staff:can', 'su']);
    expect(reachable.filter((l) => !l.middlewares.some(gate.gateJudges)).map((l) => l.method + ' ' + l.path)).toEqual([]);
    // the mark itself: a function's own true, nothing looser
    const marked = (fn) => typeof fn === 'function' && fn.judgesCodeRun === true;
    expect(reachable.filter((l) => !l.middlewares.some(marked)).map((l) => l.method + ' ' + l.path)).toEqual(DYNAMIC.map((d) => d[0] + ' ' + d[1]));
    // every function that carries the mark comes from one of the two gate files, and each of those calls judge()
    const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
    const carriers = new Set();
    for (const l of layers) for (const fn of l.middlewares) if (marked(fn)) carriers.add(fn === jwtOrApiKey ? 'jwtOrApiKey' : fn.name);
    expect([...carriers].sort()).toEqual(['jwtOrApiKey', 'staffAuth']);
    const marks = [];
    for (const dir of ['lib', 'routes', 'services', 'startup']) {
      for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter((n) => String(n).endsWith('.js'))) {
        if (fs.readFileSync(path.join(ROOT, dir, String(f)), 'utf8').match(/judgesCodeRun\s*=\s*true\b/)) marks.push(dir + '/' + f);   // an assignment, not a comparison
      }
    }
    expect(marks.sort()).toEqual(['lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js']);
    for (const f of marks) expect(fs.readFileSync(path.join(ROOT, f), 'utf8').split('codeRunGate.judge(').length).toBe(2);
  });

  test('the named route-local gates: each name is defined in the one file the table names, and used on no other route', () => {
    expect(Object.keys(gate.DYNAMIC_GATES).sort()).toEqual(['gateByScope', 'perKeyGate']);
    const catalog = require('../lib/routeCatalog');
    const named = catalog.listRouteLayers(catalog.appFromRoutes())
      .filter((l) => l.middlewares.some((fn) => Object.prototype.hasOwnProperty.call(gate.DYNAMIC_GATES, fn.name || '')))
      .map((l) => l.method + ' ' + l.path);
    expect(named).toEqual(DYNAMIC.map((d) => d[0] + ' ' + d[1]));
    for (const [name, where] of Object.entries(gate.DYNAMIC_GATES)) {
      const file = where.split(':')[0];
      const defs = fs.readdirSync(path.join(ROOT, 'routes')).filter((n) => n.endsWith('.js'))
        .filter((n) => new RegExp('function ' + name + '\\b|\\b' + name + '\\s*=').test(fs.readFileSync(path.join(ROOT, 'routes', n), 'utf8')))
        .map((n) => 'routes/' + n);
      expect(defs).toEqual([file]);
    }
    expect(gate.gateJudges(function perKeyGate() {})).toBe(true);
    expect(gate.gateJudges(function staffAuth() {})).toBe(false);
    expect(gate.gateJudges(Object.assign(() => {}, { judgesCodeRun: 1 }))).toBe(false);
    expect(gate.gateJudges(null)).toBe(false);
  });
});

describe('a staff route behind a gate that does not judge is closed to a tagged request', () => {
  let srv, at, hits;
  beforeAll(async () => {
    const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
    // A gate some later slice might write: it reads as a staff gate to the catalog and never asks judge().
    const futureGate = Object.assign(function futureGate(req, _res, next) { req.auth = { userId: 2 }; next(); },
      { authMeta: Object.freeze({ kind: 'staff', can: null, roles: Object.freeze([]), allowApiKey: false }) });
    const app = express();
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(gate.middleware());
    const router = express.Router();
    router.get('/api/future', futureGate, (_req, res) => { hits.push('future'); res.json({ ok: true }); });
    router.get('/api/marked', jwtOrApiKey, (_req, res) => { hits.push('marked'); res.json({ ok: true }); });
    // a route of the KEY class whose chain also holds a marked gate: the class closes it
    const keyScope = Object.assign(function keyScope(_req, _res, next) { next(); }, { authMeta: Object.freeze({ kind: 'keyScope', scope: 'x' }) });
    router.get('/api/keyish', jwtOrApiKey, keyScope, (_req, res) => { hits.push('keyish'); res.json({ ok: true }); });
    // one path registered twice: the unmarked registration closes it
    router.get('/api/twice', jwtOrApiKey, (_req, _res, next) => next());
    router.get('/api/twice', futureGate, (_req, res) => { hits.push('twice'); res.json({ ok: true }); });
    app.use(router);
    srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    at = 'http://127.0.0.1:' + srv.address().port;
  });
  afterAll(async () => { if (srv) await new Promise((r) => srv.close(r)); });
  beforeEach(() => { hits = []; });
  const get = async (url, headers) => { const keep = base; base = at; try { return await call('GET', url, headers); } finally { base = keep; } };

  test('the catalog reads the unmarked gate as a staff gate (so only the mark stands between it and a run)', () => {
    const catalog = require('../lib/routeCatalog');
    const fn = Object.assign(function futureGate() {}, { authMeta: { kind: 'staff', can: null, roles: [], allowApiKey: false } });
    expect(gate.STAFF_CLASSES.has(catalog.classifyChain([fn]).authClass)).toBe(true);
  });
  test('tagged: 403 with the fixed sentence, the handler never runs, no run lookup, the refusal is logged', async () => {
    const r = await get('/api/future', { ...bearer(), ...tag(41) });
    await settle();
    expect(r).toEqual(REFUSED('route-class'));
    expect(hits).toEqual([]);
    expect(db.lookups).toEqual([]);
    expect(db.audit.map((a) => [a.route, a.auth_status, a.headers['x-yc-code-run']])).toEqual([['/api/future', 'code_run_refused', '41']]);
  });
  test('a marked gate does not open a route of another class', async () => {
    const catalog = require('../lib/routeCatalog');
    const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
    const keyScope = Object.assign(function keyScope() {}, { authMeta: { kind: 'keyScope', scope: 'x' } });
    expect(catalog.classifyChain([jwtOrApiKey, keyScope]).authClass).toBe('key');
    expect([jwtOrApiKey, keyScope].some(gate.gateJudges)).toBe(true);
    expect(await get('/api/keyish', { ...bearer(), ...tag(41) })).toEqual(REFUSED('route-class'));
    expect(hits).toEqual([]);
    expect(db.lookups).toEqual([]);
  });
  test('a path registered twice, once behind the unmarked gate: refused', async () => {
    expect(await get('/api/twice', { ...bearer(), ...tag(41) })).toEqual(REFUSED('route-class'));
    expect(hits).toEqual([]);
  });
  test('a route the chain table does not hold is not judged; a chain that cannot be read closes the route', async () => {
    const catalog = require('../lib/routeCatalog');
    const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
    const mkRouter = () => { const r = express.Router(); r.get('/api/marked', jwtOrApiKey, (_q, s) => s.json({ ok: true })); return r; };
    const app = express();
    app.use(mkRouter());
    expect(gate._chainJudges(app, { method: 'GET', path: '/api/marked' }, catalog)).toBe(true);
    expect(gate._chainJudges(app, { method: 'POST', path: '/api/marked' }, catalog)).toBe(false);
    expect(gate._chainJudges(app, { method: 'GET', path: '/api/nowhere' }, catalog)).toBe(false);
    // over HTTP: the catalog finds the route (its own walk), then the gate's read of the chain fails
    let n = 0;
    const spy = jest.spyOn(catalog, 'listRouteLayers').mockImplementation(() => { n++; throw new Error('stack unreadable'); });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const app2 = express();
    app2.use((req, _res, next) => { req.db = db; next(); });
    app2.use(gate.middleware());
    app2.use(mkRouter());
    const s2 = await new Promise((r) => { const s = app2.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const keep = base; base = 'http://127.0.0.1:' + s2.address().port;
      let r;
      try { r = await call('GET', '/api/marked', { ...bearer(), ...tag(41) }); } finally { base = keep; }
      expect(n).toBe(1);
      expect(r).toEqual(REFUSED('route-class'));
      expect(db.lookups).toEqual([]);
    } finally {
      spy.mockRestore(); err.mockRestore();
      await new Promise((r) => s2.close(r));
    }
  });
  test('the same request to a marked route in the same app goes on, and untagged the unmarked route answers', async () => {
    expect((await get('/api/marked', { ...bearer(), ...tag(41) })).status).toBe(200);
    expect(db.lookups).toEqual([[41, 'code_box', 2]]);
    expect((await get('/api/future', bearer())).status).toBe(200);
    expect(hits).toEqual(['marked', 'future']);
  });
});

describe('the superuser step-up of a tagged call is this run\'s own', () => {
  const SU = { sub: 6, username: 'su6', roles: ['su'] };
  const OPENED = Math.floor(Date.now() / 1000) - 100;
  // Signed as lib/auth.superuser.js mints it, with the issue time chosen here.
  const elev = (iat, sub = 6) => jwt.sign({ sub: String(sub), aud: 'su-elev', pwv: 0, iat }, process.env.JWT_SECRET, { expiresIn: 900 });
  // A superuser tool behind the step-up that is an ordinary call for a run (the console itself asks for a confirmation first: S2c).
  const sql = (headers) => call('POST', '/admin/db/saved-queries', { ...bearer(SU), ...headers }, { name: 'n', query: 'SELECT 1' });
  const needsStepUp = (r) => r.status === 401 && r.body && r.body.code === 'elevation_required';
  beforeEach(() => { db.runs.set(77, 6); db.opened.set(77, OPENED); });

  test('the test token is one the real check accepts: untagged, a password confirmed long before is honoured as always', async () => {
    const r = await sql({ 'X-SU-Elevation': elev(OPENED - 500) });
    expect(needsStepUp(r)).toBe(false);
    expect(r.status).not.toBe(401);
    expect(db.lookups).toEqual([]);
    expect(needsStepUp(await sql({}))).toBe(true);   // and without one the console asks
  });
  test('tagged, confirmed BEFORE the run was opened: answered exactly as when no elevation is held', async () => {
    const none = await sql(tag(77));
    const old = await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED - 500) });
    expect(needsStepUp(old)).toBe(true);
    expect(old).toEqual(none);
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED - 1) }))).toBe(true);
  });
  test('tagged, confirmed in the SAME second the run row was written: no order is proven, so not honoured', async () => {
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED) }))).toBe(true);
  });
  test('tagged, confirmed in a later second: honoured', async () => {
    const r = await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED + 1) });
    expect(needsStepUp(r)).toBe(false);
    expect(r.status).not.toBe(401);
    expect(r.status).not.toBe(403);
  });
  test('a row time that carries a fraction rounds up: a confirmation inside that second is not honoured', async () => {
    db.opened.set(77, OPENED + 0.4);
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED + 1) }))).toBe(true);
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED + 2) }))).toBe(false);
  });
  test.each([['null', null], ['text', 'soon'], ['NaN', NaN]])('a row time that cannot be read (%s): nothing is honoured', async (_n, v) => {
    db.opened.set(77, v);
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED + 50) }))).toBe(true);
  });
  test('another user\'s later confirmation, and a token that is not an elevation, are not honoured', async () => {
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': elev(OPENED + 5, 2) }))).toBe(true);
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': token(SU) }))).toBe(true);
    expect(needsStepUp(await sql({ ...tag(77), 'X-SU-Elevation': 'x' }))).toBe(true);
  });
  test('judge takes the old token OFF the request (every later reader sees none) and leaves a fresh one', async () => {
    const mk = (iat) => ({ method: 'POST', headers: { 'x-yc-code-run': '77', 'x-su-elevation': elev(iat) }, _codeRunTag: { id: 77 }, db, originalUrl: '/x', socket: {} });
    const res = { status() { return this; }, json() { return this; } };
    const stale = mk(OPENED - 5);
    expect(await gate.judge(stale, res, SU, () => {})).toBe(true);
    expect('x-su-elevation' in stale.headers).toBe(false);
    expect(stale.codeRun).toEqual({ id: 77, userId: 6, openedAt: OPENED });
    const fresh = mk(OPENED + 5);
    const sent = fresh.headers['x-su-elevation'];
    expect(await gate.judge(fresh, res, SU, () => {})).toBe(true);
    expect(fresh.headers['x-su-elevation']).toBe(sent);
    // somebody else's later confirmation is not this user's: off the request too
    const theirs = mk(OPENED + 5);
    theirs.headers['x-su-elevation'] = elev(OPENED + 5, 2);
    expect(await gate.judge(theirs, res, SU, () => {})).toBe(true);
    expect('x-su-elevation' in theirs.headers).toBe(false);
  });
});

describe('the audit logger keeps the tag', () => {
  test('x-yc-code-run is not a credential header to lib/auth.jwtOrApiKey', () => {
    const { CREDENTIAL_HEADER_RE } = require('../lib/auth.jwtOrApiKey');
    expect(CREDENTIAL_HEADER_RE.test(rules.HEADER)).toBe(false);
    expect(HEADER.toLowerCase()).toBe(rules.HEADER);
  });
});
