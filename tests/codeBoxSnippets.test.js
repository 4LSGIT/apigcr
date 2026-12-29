// tests/codeBoxSnippets.test.js
//
// Snippet box S2b, the parts that need no engine (ref/MCP_OAUTH_DESIGN.md §13.3):
//   - the owner's routes in routes/api.codeBox.js — GET /api/code-box/snippets/:id,
//     POST …/withdraw, and POST /api/code-box/runs with `snippet_id` — on the
//     REAL router and the real staff gate, over a stub pool that answers the
//     statements services/mcpSnippets.js sends (an unscripted one throws);
//   - who is refused by the handler whatever the rows say (View-as, a
//     connection's token);
//   - that Casey and a connection's api_get are closed to /api/code-box;
//   - what the connecting AI app is told: byte-for-byte the old hand-off note
//     while the snippet tools are NOT listed, the filed-snippet note when they are;
//   - the consent wording for `read`, which names filing only while it is on.
// Casey's read (S3) is OFF in this file — the stub answers casey_snippet_review
// '0' — so every expectation here is also the proof that, off, the routes are
// what they were before S3. On: tests/codeBoxSnippetReview.test.js.
// The SQL predicates and the row types are tests/codeBoxSnippets.mysql.test.js.
// Hosts are example.test; every value is made up.

'use strict';

process.env.JWT_SECRET = 'code-box-snippets-test-secret';
process.env.JWT_VERSION = '1';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const router = require('../routes/api.codeBox');
const S = require('../services/mcpSnippets');
const G = require('../services/mcp/grantTools');
const { RUN_LIFETIME_MIN } = require('../lib/codeRunGate');

const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn c.status;  ';
const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
const SU_ROW = { user_auth: 'authorized', roles: 'staff,su' };

/** A pool that holds snippets, grants, users and one setting, and answers only the statements it knows. */
function makeDb({ setting = '1', users = { 6: SU_ROW }, snippets, grants, table = true, corrupt = false } = {}) {
  const rows = snippets || [
    { id: 5, user_id: 6, grant_id: 11, client_name: 'Example AI', title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', code: CODE, code_sha256: sha(CODE), replaces_id: null, created_at: new Date('2026-12-26T15:04:05Z'), withdrawn_at: null },
    { id: 6, user_id: 9, grant_id: 12, client_name: 'Other AI', title: 'Not yours', purpose: 'p', code: 'return 9;', code_sha256: sha('return 9;'), replaces_id: null, created_at: new Date('2026-12-26T16:00:00Z'), withdrawn_at: null },
  ];
  const g = grants || { 11: { id: 11, user_id: 6, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 }, 12: { id: 12, user_id: 9, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 } };
  const audits = []; const seen = [];
  const missing = () => Object.assign(new Error("Table 'x.mcp_snippets' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', sqlMessage: "Table 'x.mcp_snippets' doesn't exist" });
  return {
    rows, audits, seen,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
      seen.push(s);
      if (/^SELECT `value` FROM app_settings WHERE `key` = \? LIMIT 1$/.test(s)) {
        if (params[0] === 'casey_snippet_review') return [[{ value: '0' }]];   // Casey's read: off in this file
        if (params[0] !== 'mcp_snippets_enabled') throw new Error('unexpected setting ' + params[0]);
        return [setting === null ? [] : [{ value: setting }]];   // null = no row
      }
      if (/^SELECT user_auth, roles, user_type FROM users WHERE user = \? LIMIT 1$/.test(s)) { const u = users[params[0]]; return [u ? [u] : []]; }
      if (/mcp_snippets/.test(s) && !table) throw missing();
      if (/^SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH\(code\) AS bytes, replaces_id, created_at, withdrawn_at FROM mcp_snippets WHERE id = \? AND user_id = \? LIMIT 1$/.test(s)) {
        // as the engine would: a parameter that is not a number never reaches here from the routes
        if (typeof params[0] !== 'number' || typeof params[1] !== 'number') throw new Error('a non-number reached the id comparison: ' + JSON.stringify(params));
        const r = rows.find((x) => x.id === params[0] && x.user_id === params[1]);
        return [r ? [{ ...r, code_sha256: corrupt ? sha('other') : r.code_sha256, bytes: Buffer.byteLength(r.code, 'utf8') }] : []];
      }
      if (/^SELECT g\.id, g\.user_id, g\.revoked_at, g\.jwt_version, u\.user_auth, EXISTS \(.*\) AS has_key FROM mcp_grants g LEFT JOIN users u ON u\.user = g\.user_id WHERE g\.id = \? LIMIT 1$/.test(s)) {
        return [g[params[0]] ? [g[params[0]]] : []];
      }
      // AI user B2: on the way to "is the caller named", the filing grant is read whole to learn for whom the row opens
      // (services/mcpSnippets openOwnerOf). Every grant here is a person's own: no approver, a person's kind.
      if (s === 'SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g ON g.id = ? AND g.user_id = u.user WHERE u.user = ? LIMIT 1') {
        const x = g[params[0]];
        return [[x && x.user_id === params[1] ? { ...x, user_type: 1 } : { id: null, user_auth: 'authorized', user_type: 1 }]];   // every user of this file is a person; no grant of theirs: the grant's columns are NULL
      }
      // S4 (people the owner named): asked only once the caller is known not to be the owner. Nobody is named in
      // this file — tests/codeBoxSnippetOpeners.test.js is where someone is — so every expectation here is also
      // the proof that, with no one named, a snippet is its owner's alone.
      if (/^SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH\(code\) AS bytes, replaces_id, created_at, withdrawn_at FROM mcp_snippets WHERE id = \? LIMIT 1$/.test(s)) {
        if (typeof params[0] !== 'number') throw new Error('a non-number reached the id comparison: ' + JSON.stringify(params));
        const r = rows.find((x) => x.id === params[0]);
        return [r ? [{ ...r, bytes: Buffer.byteLength(r.code, 'utf8') }] : []];
      }
      if (/^SELECT 1 AS named FROM mcp_snippet_openers o JOIN users u ON u\.user = o\.opener_user_id JOIN users ow ON ow\.user = o\.owner_user_id WHERE o\.owner_user_id = \? AND o\.opener_user_id = \? AND u\.user_auth LIKE 'authorized%' AND \(u\.user_type NOT IN \(0, 2\)\) AND \(ow\.user_type NOT IN \(0, 2\)\) LIMIT 1$/.test(s)) return [[]];
      if (/^SELECT id, replaces_id FROM mcp_snippets WHERE user_id = \?$/.test(s)) return [rows.filter((x) => x.user_id === params[0]).map((x) => ({ id: x.id, replaces_id: x.replaces_id }))];
      if (/^SELECT MAX\(id\) AS id FROM mcp_snippets WHERE replaces_id = \? AND user_id = \? AND withdrawn_at IS NULL$/.test(s)) {
        const ids = rows.filter((x) => x.replaces_id === params[0] && x.user_id === params[1] && x.withdrawn_at == null).map((x) => x.id);
        return [[{ id: ids.length ? Math.max(...ids) : null }]];
      }
      if (/^UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP\(\) WHERE id = \? AND user_id = \? AND withdrawn_at IS NULL$/.test(s)) {
        const r = rows.find((x) => x.id === params[0] && x.user_id === params[1] && x.withdrawn_at == null);
        if (r) r.withdrawn_at = new Date('2026-12-27T10:00:00Z');
        return [{ affectedRows: r ? 1 : 0 }];
      }
      if (/^SELECT id, withdrawn_at FROM mcp_snippets WHERE id = \? AND user_id = \? LIMIT 1$/.test(s)) {
        const r = rows.find((x) => x.id === params[0] && x.user_id === params[1]);
        return [r ? [{ id: r.id, withdrawn_at: r.withdrawn_at }] : []];
      }
      if (/INSERT INTO admin_audit_log/.test(s)) {
        const [tool, user_id, username, route, method, status, , , , , details] = params;
        audits.push({ tool, user_id, username, route, method, status, details: JSON.parse(details) });
        return [{ insertId: 40 + audits.length }];
      }
      throw new Error('unscripted query: ' + s);
    },
  };
}

function token({ sub = 6, username = 'it', roles = ['staff', 'su'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function call(db, method, url, body, tok = token(), extraHeaders = {}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = body === undefined ? null : JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url,
        headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...extraHeaders } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b }); });
      });
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}
const get = (db, id, tok) => call(db, 'GET', '/api/code-box/snippets/' + id, undefined, tok);
const withdraw = (db, id, tok) => call(db, 'POST', '/api/code-box/snippets/' + id + '/withdraw', {}, tok);
const run = (db, body, tok) => call(db, 'POST', '/api/code-box/runs', body, tok);

let errSpy;
beforeEach(() => { errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { errSpy.mockRestore(); });

describe('GET /api/code-box/snippets/:id', () => {
  test('the owner gets the snippet: its text fields, the code as filed, its version, size, hash and whether it may run', async () => {
    const db = makeDb();
    expect(await get(db, 5)).toEqual({ status: 200, body: { status: 'success', snippet: {
      id: 5, title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', client_name: 'Example AI',
      created_at: '2026-12-26T15:04:05.000Z', version: 1, bytes: Buffer.byteLength(CODE, 'utf8'), sha256: sha(CODE), code: CODE,
      runnable: true, reason: null, withdrawn: false, newer_id: null, mine: true, may_run: true,
    } } });
    // may_run is the server's own answer, from the row read now: the same person, no longer a superuser, may read and not run
    const plain = (await get(makeDb({ users: { 6: { user_auth: 'authorized', roles: 'staff' } } }), 5)).body.snippet;
    expect([plain.mine, plain.runnable, plain.may_run, 'owner_name' in plain]).toEqual([true, true, false, false]);
  });

  test('every other case is ONE answer: a missing id, another person\'s, and every id that is not a whole number above zero', async () => {
    const db = makeDb();
    for (const id of ['6', '999', '0', '-5', '5.0', '05', '1e1', '5abc', 'abc', '%205', '5%20', '0x5', '99999999999999999', 'null', '[5]', '%5B5%5D', '{"id":5}', '5,6']) {
      expect([id, await get(db, id)]).toEqual([id, NOT_FOUND]);
    }
    // none of the malformed ids reached the table, and the stub would have thrown on a non-number
    expect(db.seen.filter((s) => /FROM mcp_snippets WHERE id = \? AND user_id = \?/.test(s))).toHaveLength(2);   // '6' and '999' only
  });

  test('the setting is a real switch: anything but exactly 1 is the same 404, and the table is never read', async () => {
    for (const setting of ['0', null, 'true', ' 1', '01', '']) {
      const db = makeDb({ setting });
      expect([setting, await get(db, 5)]).toEqual([setting, NOT_FOUND]);
      expect(db.seen.some((s) => /mcp_snippets/.test(s))).toBe(false);
    }
  });

  test('the table is not there (the migration has not run): the same 404', async () => {
    expect(await get(makeDb({ table: false }), 5)).toEqual(NOT_FOUND);
  });

  test('a database fault is a 500 that says nothing of the snippet', async () => {
    const db = makeDb();
    const real = db.query;
    db.query = async (sql, p) => { if (/FROM mcp_snippets WHERE id/.test(String(sql))) throw new Error('db down'); return real(sql, p); };
    expect(await get(db, 5)).toEqual({ status: 500, body: { status: 'error', message: 'The snippet could not be read' } });
  });

  test('not runnable, with the reason in words: withdrawn; the filing connection ended, lapsed, signed out, its person de-authorised, gone', async () => {
    const conn = 'The AI connection that filed this snippet is no longer active. It can no longer be run.';
    const base = { id: 11, user_id: 6, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 };
    for (const [what, grant, reason] of [
      ['ended', { ...base, revoked_at: new Date() }, conn],
      ['no key left', { ...base, has_key: 0 }, conn],
      ['signed out everywhere since', { ...base, jwt_version: 0 }, conn],
      ['person no longer authorized', { ...base, user_auth: 'disabled' }, conn],
      ['another person\'s grant row', { ...base, user_id: 9 }, conn],
      ['no grant row', null, conn],
    ]) {
      const db = makeDb({ grants: grant ? { 11: grant } : {} });
      const r = await get(db, 5);
      expect([what, r.status, r.body.snippet.runnable, r.body.snippet.reason, r.body.snippet.withdrawn, r.body.snippet.may_run]).toEqual([what, 200, false, reason, false, false]);
      expect(r.body.snippet.code).toBe(CODE);   // still readable
    }
    const db = makeDb();
    db.rows[0].withdrawn_at = new Date();
    const r = await get(db, 5);
    expect([r.body.snippet.runnable, r.body.snippet.reason, r.body.snippet.withdrawn]).toEqual([false, 'This snippet was discarded. It can no longer be run.', true]);
  });

  test('version and newer_id: a replacement of the same owner that is not withdrawn; never another person\'s', async () => {
    const mk = (id, user_id, replaces_id, withdrawn = false) => ({ id, user_id, grant_id: user_id === 6 ? 11 : 12, client_name: null, title: 't' + id, purpose: 'p', code: 'return ' + id + ';', code_sha256: sha('return ' + id + ';'), replaces_id, created_at: new Date('2026-12-26T15:00:00Z'), withdrawn_at: withdrawn ? new Date() : null });
    const db = makeDb({ snippets: [mk(5, 6, null), mk(7, 6, 5), mk(8, 6, 5, true), mk(9, 9, 5), mk(10, 6, 7)] });
    const of = async (id) => { const s = (await get(db, id)).body.snippet; return [s.version, s.newer_id, s.client_name]; };
    expect(await of(5)).toEqual([1, 7, null]);      // 8 is withdrawn, 9 is another person's
    expect(await of(7)).toEqual([2, 10, null]);
    expect(await of(10)).toEqual([3, null, null]);
  });

  test('no token, a key header, a portal token: the staff gate\'s own answer, before any snippet is read', async () => {
    const db = makeDb();
    expect((await get(db, 5, null)).status).toBe(401);
    expect((await get(db, 5, jwt.sign({ sub: 6, aud: 'contact' }, process.env.JWT_SECRET))).status).toBe(401);
    // an API key — even the valid internal one — is not a staff sign-in: read and discard both refuse it
    const fc = require('../lib/firmConfig');
    const spy = jest.spyOn(fc, 'cfg').mockImplementation((k) => (k === 'internal_api_key' ? 'internal-test-key' : null));
    try {
      const key = { 'x-api-key': 'internal-test-key' };
      expect((await call(db, 'GET', '/api/code-box/snippets/5', undefined, null, key)).status).toBe(401);
      expect((await call(db, 'POST', '/api/code-box/snippets/5/withdraw', {}, null, key)).status).toBe(401);
      expect((await call(db, 'POST', '/api/code-box/snippets/5/withdraw', {}, null)).status).toBe(401);
    } finally { spy.mockRestore(); }
    expect(db.seen).toEqual([]);
    expect(db.rows[0].withdrawn_at).toBeNull();
  });
});

describe('the handlers refuse what the gate lets through: View-as and a connection\'s token', () => {
  const handlerOf = (method, path) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const ask = async (method, path, auth, extra = {}) => {
    const db = makeDb();
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await handlerOf(method, path)({ params: { id: '5' }, body: {}, auth: { userId: 6, username: 'it', ...auth }, db, headers: {}, socket: {}, originalUrl: path, method: method.toUpperCase(), ...extra }, res);
    return { out, db };
  };
  test('the plain identity is let through by each handler (so each case below is refused by its own clause)', async () => {
    expect((await ask('get', '/api/code-box/snippets/:id', {})).out.status).toBe(200);
    expect((await ask('post', '/api/code-box/snippets/:id/withdraw', {})).out.status).toBe(200);
    expect((await ask('get', '/api/code-box/snippets/:id', { userId: '6' })).out.status).toBe(200);   // a token that carries the id as text
  });
  test.each([
    ['a connected AI app\'s token', { mcpGrant: { id: 11 } }],
    ['a View-as session', { viewAs: true }],
    ['a View-as session, by its actor', { impersonator: { userId: 1, username: 'x' } }],
    ['a user id that is not a whole number', { userId: [6] }],
    ['a user id that is not a whole number (text)', { userId: '6 OR 1=1' }],
  ])('%s: the one 404 on read and on discard, and nothing is read or changed', async (_n, auth) => {
    for (const [m, p] of [['get', '/api/code-box/snippets/:id'], ['post', '/api/code-box/snippets/:id/withdraw']]) {
      const { out, db } = await ask(m, p, auth);
      expect({ status: out.status, body: out.body }).toEqual(NOT_FOUND);
      expect(db.seen).toEqual([]);
      expect(db.rows[0].withdrawn_at).toBeNull();
    }
  });
});

describe('POST /api/code-box/snippets/:id/withdraw', () => {
  test('the owner discards it once: the first time is kept, a second call answers the same', async () => {
    const db = makeDb();
    const first = await withdraw(db, 5);
    expect(first).toEqual({ status: 200, body: { status: 'success', id: 5, withdrawn_at: '2026-12-27T10:00:00.000Z' } });
    db.rows[0].withdrawn_at = new Date('2026-12-27T10:00:00Z');
    expect(await withdraw(db, 5)).toEqual(first);
    expect((await get(db, 5)).body.snippet.runnable).toBe(false);
  });
  test('the same 404 for another person\'s, a missing id, a malformed id, the setting off, no table — and nothing changes', async () => {
    const db = makeDb();
    for (const id of ['6', '999', '0', 'abc', '5.5', '[5]']) expect([id, await withdraw(db, id)]).toEqual([id, NOT_FOUND]);
    expect(db.rows.map((r) => r.withdrawn_at)).toEqual([null, null]);
    const off = makeDb({ setting: '0' });
    expect(await withdraw(off, 5)).toEqual(NOT_FOUND);
    expect(off.rows[0].withdrawn_at).toBeNull();
    expect(await withdraw(makeDb({ table: false }), 5)).toEqual(NOT_FOUND);
  });
});

describe('POST /api/code-box/runs with snippet_id', () => {
  test('the owner, a superuser, sealed: the code comes from the row, the audit row carries it with the snippet id and hash, and the answer hands it back', async () => {
    const db = makeDb();
    const r = await run(db, { snippet_id: 5, mode: 'sealed' });
    expect(r).toEqual({ status: 200, body: { status: 'success', run_id: 41, mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60, snippet_id: 5, sha256: sha(CODE), code: CODE } });
    expect(db.audits).toEqual([{ tool: 'code_box', user_id: 6, username: 'it', route: '/api/code-box/runs', method: 'POST', status: 'run',
      details: { code: CODE, mode: 'sealed', snippet_id: 5, snippet_sha256: sha(CODE) } }]);
  });

  test('a posted `code` beside snippet_id is refused, whatever it holds — the same text included — and nothing is recorded', async () => {
    const db = makeDb();
    for (const code of ['return "something else";', CODE, '', null, 5, ['x']]) {
      expect(await run(db, { snippet_id: 5, mode: 'sealed', code })).toEqual({ status: 400, body: { status: 'error', message: 'code is not sent with snippet_id: the filed code is what runs' } });
    }
    expect(db.audits).toEqual([]);
    expect(db.seen).toEqual([]);
  });

  test('page mode, or no mode, with snippet_id: refused — a filed snippet never runs as page code', async () => {
    const db = makeDb();
    for (const body of [{ snippet_id: 5 }, { snippet_id: 5, mode: 'page' }]) {
      expect(await run(db, body)).toEqual({ status: 400, body: { status: 'error', message: "A filed snippet runs sealed only: send mode 'sealed'" } });
    }
    expect((await run(db, { snippet_id: 5, mode: ['sealed'] })).status).toBe(400);
    expect(db.audits).toEqual([]);
    expect(db.seen).toEqual([]);
  });

  test('snippet_id is a number or nothing: text, an array, an object, null, a fraction, zero — the one 404, never a page-mode run of nothing', async () => {
    const db = makeDb();
    for (const snippet_id of ['5', [5], { id: 5 }, null, 5.5, 0, -5, true, 1e21, '']) {
      expect([JSON.stringify(snippet_id), await run(db, { snippet_id, mode: 'sealed' })]).toEqual([JSON.stringify(snippet_id), NOT_FOUND]);
    }
    expect(db.audits).toEqual([]);
    expect(db.seen.some((s) => /mcp_snippets/.test(s))).toBe(false);
  });

  test('another person\'s, a missing id, the setting off, no table: the one 404 and no run', async () => {
    for (const [db, id] of [[makeDb(), 6], [makeDb(), 999], [makeDb({ setting: '0' }), 5], [makeDb({ setting: null }), 5], [makeDb({ table: false }), 5]]) {
      expect(await run(db, { snippet_id: id, mode: 'sealed' })).toEqual(NOT_FOUND);
      expect(db.audits).toEqual([]);
    }
  });

  test('not runnable NOW: 409 with the reason, and no run', async () => {
    const base = { id: 11, user_id: 6, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 };
    const conn = { status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: 'The AI connection that filed this snippet is no longer active. It can no longer be run.' } };
    for (const grant of [{ ...base, revoked_at: new Date() }, { ...base, has_key: 0 }, { ...base, jwt_version: 2 }, { ...base, user_auth: 'disabled' }, null]) {
      const db = makeDb({ grants: grant ? { 11: grant } : {} });
      expect(await run(db, { snippet_id: 5, mode: 'sealed' })).toEqual(conn);
      expect(db.audits).toEqual([]);
    }
    const db = makeDb();
    db.rows[0].withdrawn_at = new Date();
    expect(await run(db, { snippet_id: 5, mode: 'sealed' })).toEqual({ status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: 'This snippet was discarded. It can no longer be run.' } });
    expect(db.audits).toEqual([]);
  });

  test('someone who is not a superuser and whom nobody named learns nothing about an id: ONE refusal, the same bytes for their own snippet, another person\'s, a missing id, a malformed one, the switch off, no table', async () => {
    const refused = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };
    const plain = { users: { 6: { user_auth: 'authorized', roles: 'staff' }, 9: SU_ROW } };
    const answers = [];
    for (const id of [5, 6, 999, '5', [5], null, 5.5, 0]) {
      const db = makeDb(plain);
      answers.push(JSON.stringify(await run(db, { snippet_id: id, mode: 'sealed' })));
      expect(db.audits).toEqual([]);
    }
    for (const o of [{ setting: '0' }, { table: false }]) answers.push(JSON.stringify(await run(makeDb({ ...plain, ...o }), { snippet_id: 5, mode: 'sealed' })));
    expect([...new Set(answers)]).toEqual([JSON.stringify(refused)]);
    // free-form sealed code is a superuser's alone, as before: refused before anything else is read
    const db = makeDb(plain);
    expect(await run(db, { code: 'return 1;', mode: 'sealed' })).toEqual(refused);
    expect(db.seen.some((s) => /mcp_snippets|app_settings/.test(s))).toBe(false);
    expect(db.audits).toEqual([]);
    // read-only View-as reaches this route (it may open a page-mode run): sealed is refused, snippet or not
    const t = token({ sub: 6, extra: { view_as: true, view_as_mode: 'readonly', act: { sub: '2', username: 'other' } } });
    expect(await run(makeDb({ users: { 6: SU_ROW, 2: SU_ROW } }), { snippet_id: 5, mode: 'sealed' }, t)).toEqual(refused);
  });

  test('a row that no longer matches its own SHA-256 is not run', async () => {
    const db = makeDb({ corrupt: true });
    const alerting = require('../lib/alerting');
    const spy = jest.spyOn(alerting, 'alert').mockResolvedValue(undefined);
    try {
      expect(await run(db, { snippet_id: 5, mode: 'sealed' })).toEqual({ status: 500, body: { status: 'error', message: 'The snippet could not be verified' } });
      expect(db.audits).toEqual([]);
      // IT hears of it: one alert, severity error (not transient), naming the row — and never carrying the code
      expect(spy.mock.calls).toEqual([[db, { source: 'app', kind: 'snippet_hash_mismatch', severity: 'error', group_key: 'code_box:snippet_hash_mismatch',
        title: 'A filed snippet no longer matches its stored hash — it was not run',
        message: 'Snippet 5 (owner user 6, AI connection 11): the code in mcp_snippets does not match its stored SHA-256. Its owner pressed Run and the run was refused; nothing ran. The code of a row never changes after it is filed, so find out what wrote to it.',
        ref_table: 'mcp_snippets', ref_id: 5 }]]);
      expect(JSON.stringify(spy.mock.calls[0][1])).not.toMatch(/apiSend|c\.status/);
      // an alert that fails, either way, changes nothing about the answer
      spy.mockRejectedValue(new Error('alerting is down'));
      expect((await run(db, { snippet_id: 5, mode: 'sealed' })).status).toBe(500);
      spy.mockImplementation(() => { throw new Error('alerting threw'); });
      expect((await run(db, { snippet_id: 5, mode: 'sealed' })).status).toBe(500);
      expect(db.audits).toEqual([]);
      // a snippet that verifies raises nothing
      spy.mockClear();
      expect((await run(makeDb(), { snippet_id: 5, mode: 'sealed' })).status).toBe(200);
      expect((await get(db, 5)).status).toBe(200);             // reading is not the check
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('a run without snippet_id is what it was: the posted code, no snippet keys in the row or the answer', async () => {
    const db = makeDb();
    expect(await run(db, { code: 'return 1;', mode: 'sealed' })).toEqual({ status: 200, body: { status: 'success', run_id: 41, mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60 } });
    expect(await run(db, { code: 'return 2;' })).toEqual({ status: 200, body: { status: 'success', run_id: 42 } });
    expect(db.audits.map((a) => a.details)).toEqual([{ code: 'return 1;', mode: 'sealed' }, { code: 'return 2;' }]);
    expect((await run(db, { mode: 'sealed' })).status).toBe(400);
    expect(db.seen.some((s) => /mcp_snippets|app_settings/.test(s))).toBe(false);
  });
});

describe('closed to Casey and to a connection', () => {
  const catalog = require('../lib/routeCatalog');
  const rule = require('../lib/mcpGrantRule');
  const app = express();
  app.use(router);
  const cat = catalog.buildCatalog ? catalog.buildCatalog(app) : catalog.catalogFor(app);
  test.each([
    ['GET', '/api/code-box/snippets/:id'], ['POST', '/api/code-box/snippets/:id/withdraw'], ['POST', '/api/code-box/runs'], ['POST', '/api/code-box/runs/:id/finish'],
  ])('%s %s: a staff route that Casey never reads on her own and never puts on a card', (method, path) => {
    const row = cat.rows.find((r) => r.method === method && r.path === path);
    expect(row).toBeTruthy();
    expect([row.authClass, row.proposable]).toEqual(['staff', false]);
    if (method === 'GET') expect(row.autoGet).toBe(false);
  });
  test('a connection\'s api_get may not call the snippet route, at any level', () => {
    for (const levels of [['read'], ['read', 'write'], ['read', 'write', 'send', 'dev']]) {
      expect(rule.grantMayCall(levels, 'GET', '/api/code-box/snippets/5', cat)).toEqual({ ok: false, reason: 'this route is closed to a connection' });
      expect(rule.grantMayCall(levels, 'POST', '/api/code-box/snippets/5/withdraw', cat).ok).toBe(false);
      expect(rule.grantMayCall(levels, 'POST', '/api/code-box/runs', cat).ok).toBe(false);
    }
  });
});

describe('what the connecting AI app is told', () => {
  const auth = { username: 'dana', userId: 7, mcpGrant: { id: 1, clientId: 3, levels: ['read'] } };
  const h = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

  test('snippet tools NOT listed (production): the hand-off note and the whole instruction are pinned byte for byte, and say nothing of filing', () => {
    // SHA-256 of the texts. They last changed with NEVER_WRITE (services/mcp/actTools.js), which both notes end on:
    // a snippet may change an ordinary firm setting. Listing the snippet tools changes neither.
    expect([G.HANDOFF_NOTE.length, h(G.HANDOFF_NOTE)]).toEqual([1813, '219d1b21c007b27bc976298001c5f9b5550dfe6e539f5d8a153840131865a0da']);
    for (const said of [G.instructionsFor(auth), G.instructionsFor(auth, {}), G.instructionsFor(auth, { filing: false }), G.instructionsFor(auth, { filing: 'true' }), G.instructionsFor(auth, { filing: 1 }), G.instructionsFor(auth, null)]) {
      expect([said.length, h(said)]).toEqual([2467, 'e100a805f319f6e1ed5b33b84ec12886b94343dc36afe9709a52758a1a7ca5ec']);
      expect(said).toContain(G.HANDOFF_NOTE);
      expect(said).not.toMatch(/snippet_save/);
    }
  });

  test('snippet tools listed: ONE rule — file it and give the link; the Code window is what is left when that cannot be done', () => {
    const said = G.instructionsFor(auth, { filing: true });
    expect(said).toContain(G.FILED_NOTE);
    expect(said).not.toContain(G.HANDOFF_NOTE);
    expect(said.split('To change anything else').length).toBe(2);          // the rule is stated once
    expect(G.FILED_NOTE).toMatch(/File it with snippet_save and give the person the link it returns\./);
    expect(G.FILED_NOTE).toMatch(/Filing runs nothing, and you are never told whether it ran or what it returned: ask the person\./);
    expect(G.FILED_NOTE).toMatch(/For now a filed snippet is run by a superuser, or by a person that superuser has named in YisraCase; its owner can always read it there\./);
    expect(G.FILED_NOTE).toMatch(/If it cannot be filed, or the person cannot run it there, hand the same code over instead: they paste it into the Code window/);
    expect(G.FILED_NOTE.indexOf('snippet_save')).toBeLessThan(G.FILED_NOTE.indexOf('Code window'));
    expect(G.FILED_NOTE.endsWith(require('../services/mcp/actTools').NEVER_WRITE)).toBe(true);
    // everything else said at connect time is the same in both
    const cut = (s, note) => s.replace(note, '<NOTE>');
    expect(cut(said, G.FILED_NOTE)).toBe(cut(G.instructionsFor(auth), G.HANDOFF_NOTE));
    // a connection that can write (P3) is told the same rule, for what api_write does not open: the note is kept, whole but for one sentence
    const w = G.instructionsFor({ ...auth, mcpGrant: { ...auth.mcpGrant, levels: ['read', 'write'] } }, { filing: true });
    expect(w).toContain(G.FILED_NOTE.replace(G.CHANGE_ELSE, G.CHANGE_ELSE_WRITE));
    expect(w).toMatch(/File it with snippet_save and give the person the link it returns\./);
    expect(w).not.toContain(G.HANDOFF_NOTE.replace(G.CHANGE_ELSE, G.CHANGE_ELSE_WRITE));
  });

  test('routes/mcp.js asks the tool list, only for the message that carries the instructions, and passes the answer in', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'mcp.js'), 'utf8');
    expect(src).toContain("const filing = !!grant && !!req.body && req.body.method === 'initialize' && (await grantTools.readyFor(grantCtx(req))).has('snippet_save');");
    expect(src).toContain('instructions: grantTools.instructionsFor(req.auth, { filing })');
    expect(G.instructionsFor.toString()).not.toMatch(/getSetting|enabled\(|readyFor/);   // it reads no setting itself
  });
});

describe('the consent wording for `read`', () => {
  const consent = require('../routes/api.mcpOauthConsent')._test;
  test('the standing text does not name filing; the added sentence does, and promises only what is true', () => {
    expect(consent.LEVEL_TEXT.read.text).not.toMatch(/code/i);
    expect(consent.READ_FILING).toBe(' It can also file a piece of code for you: nothing runs when it does — you open it in YisraCase, read it, and run it yourself or not. Running it is limited to superusers for now.');
  });
  test('the sentence is added only while the setting reads on (source: one conditional, on the read level)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'api.mcpOauthConsent.js'), 'utf8');
    expect(src).toContain("text: t.text + (filing && id === 'read' ? READ_FILING : '')");
    expect(src).toContain('const filing = await filingOn(req.db);');
    expect(src).toMatch(/async function filingOn\(db\) \{\s+try \{ return await require\('\.\.\/services\/mcpSnippets'\)\.enabled\(db\) === true; \} catch \(_\) \{ return false; \}/);
  });
});

describe('services/mcpSnippets: the owner-side readers', () => {
  test('whyNotRunnable is isRunnable\'s verdict with a word for it, and fails closed', () => {
    const row = { id: 5, user_id: 6, grant_id: 11, withdrawn_at: null };
    const grant = { id: 11, user_id: 6, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 };
    expect(S.whyNotRunnable(row, grant, 1)).toBeNull();
    expect(S.whyNotRunnable({ ...row, withdrawn_at: new Date() }, grant, 1)).toBe('withdrawn');
    expect(S.whyNotRunnable(row, { ...grant, has_key: 0 }, 1)).toBe('connection');
    expect(S.whyNotRunnable(row, grant, 2)).toBe('connection');
    expect(S.whyNotRunnable(row, grant)).toBe('connection');          // the version was not passed
    expect(S.whyNotRunnable(row, null, 1)).toBe('connection');
    expect(S.whyNotRunnable(null, grant, 1)).toBe('connection');
    for (const args of [[row, grant, 1], [{ ...row, withdrawn_at: new Date() }, grant, 1], [row, { ...grant, revoked_at: new Date() }, 1], [row, grant, null]]) {
      expect(S.whyNotRunnable(...args) === null).toBe(S.isRunnable(...args));
    }
  });
});
