// tests/devToolsQueryLog.test.js
//
/**
 * MCP OAuth P1c-2 — services/devTools/queryLog.js (the one writer of
 * readonly_query_log) and services/devTools/scratch.js (the bodies of the two
 * single-key scratch routes), driven directly with BOTH kinds of caller.
 *
 * What a session key's routes answer and log is proven whole by capture
 * (tests/devToolsRoutes.capture.test.js) and on a real engine
 * (tests/devToolsP1c2.mysql.test.js). This file is what the capture cannot
 * reach — no route passes a connection yet:
 *   - callerOf: exactly one of { apiKeyId } / { grantId, userId }, each a
 *     positive integer; everything else throws, before any database call;
 *   - the statement: a session key's names the columns it always named and
 *     never grant_id (it must land before the migration); a connection's names
 *     grant_id and never api_key_id; sensitive_key is named only when the
 *     caller handed a boolean in;
 *   - write() rejects where note() swallows — the review tools fail closed on
 *     the first, the routes go on past the second;
 *   - scratch.put / remove for a connection: the same answers, the rows under
 *     grant_id;
 *   - SWEEPS: no file of the server but queryLog.js INSERTs into the table,
 *     and nothing under services/devTools/ asks lib/capabilities (keyAllows
 *     reads absent scopes as the legacy surface — a connection has none).
 *
 * The database is a recorder: nothing here connects anywhere.
 *
 * Run: npx jest tests/devToolsQueryLog.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const queryLog = require('../services/devTools/queryLog');
const scratch = require('../services/devTools/scratch');

const ROOT = path.join(__dirname, '..');
const KEY = { apiKeyId: 91 };
const GRANT = { grantId: 12, userId: 6 };
const CLIENT = { ip: '203.0.113.7', userAgent: 'unit-agent/1.0' };

function recorder({ fail = null, affectedRows = 1 } = {}) {
  const calls = [];
  return {
    calls,
    query: (sql, params) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: s, params });
      if (fail && fail.test(s)) return Promise.reject(new Error('unit: refused'));
      if (/^INSERT INTO readonly_query_log/.test(s)) return Promise.resolve([{ affectedRows: 1, insertId: calls.filter((c) => /^INSERT INTO readonly_query_log/.test(c.sql)).length }]);
      return Promise.resolve([{ affectedRows }]);
    },
  };
}
const settle = async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); };
/** The log rows a recorder took, as { column: value }. */
const logRows = (db) => {
  const rows = db.calls.filter((c) => /^INSERT INTO readonly_query_log/.test(c.sql)).map((c) => {
    const cols = c.sql.match(/\(([^)]*)\) VALUES/)[1].split(',').map((x) => x.trim());
    expect(cols).toHaveLength(c.params.length);
    return Object.fromEntries(cols.map((x, i) => [x, c.params[i]]));
  });
  // a connection's row is opened at `started` and closed by its id (queryLog.begin): shown here as it ends
  for (const c of db.calls.filter((x) => x.sql === 'UPDATE readonly_query_log SET row_count = ?, duration_ms = ?, status = ?, error_text = ? WHERE id = ?')) {
    Object.assign(rows[c.params[4] - 1], { row_count: c.params[0], duration_ms: c.params[1], status: c.params[2], error_text: c.params[3] });
  }
  return rows;
};

describe('callerOf — exactly one of the two shapes', () => {
  test('a session key and a connection', () => {
    expect(queryLog.callerOf({ apiKeyId: 91 })).toEqual({ kind: 'key', column: 'api_key_id', id: 91 });
    expect(queryLog.callerOf({ grantId: 12, userId: 6 })).toEqual({ kind: 'grant', column: 'grant_id', id: 12, userId: 6 });
  });

  test.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'key 91'],
    ['an empty object', {}],
    ['a key and a connection', { apiKeyId: 91, grantId: 12, userId: 6 }],
    ['a key and a grant id', { apiKeyId: 91, grantId: 12 }],
    ['a key and a user', { apiKeyId: 91, userId: 6 }],
    ['a null key id alone', { apiKeyId: null }],
    ['key id 0', { apiKeyId: 0 }],
    ['a negative key id', { apiKeyId: -3 }],
    ['a key id that is text', { apiKeyId: '91' }],
    ['a key id that is a list', { apiKeyId: [91] }],
    ['a fractional key id', { apiKeyId: 9.5 }],
    ['a grant with no user', { grantId: 12 }],
    ['a user with no grant', { userId: 6 }],
    ['grant id 0', { grantId: 0, userId: 6 }],
    ['user id 0', { grantId: 12, userId: 0 }],
    ['a grant id that is text', { grantId: '12', userId: 6 }],
    ['a user id that is text', { grantId: 12, userId: '6' }],
  ])('%s is refused', (_what, caller) => {
    let thrown = null;
    try { queryLog.callerOf(caller); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.code).toBe('DEV_TOOLS_CALLER');
  });
});

describe('the statement', () => {
  test('a session key: the ten columns its routes always sent, or nine without sensitive_key — never grant_id', () => {
    expect(queryLog.statementFor('api_key_id', true)).toBe('INSERT INTO readonly_query_log (api_key_id, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, sensitive_key, error_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    expect(queryLog.statementFor('api_key_id', false)).toBe('INSERT INTO readonly_query_log (api_key_id, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, error_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  });
  test('a connection: grant_id where the key was — never api_key_id', () => {
    expect(queryLog.statementFor('grant_id', true)).toBe('INSERT INTO readonly_query_log (grant_id, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, sensitive_key, error_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    expect(queryLog.statementFor('grant_id', false)).not.toMatch(/api_key_id|sensitive_key/);
  });
});

describe('write', () => {
  const FIELDS = { sql_text: 'SELECT 1', params_json: [5], row_count: 1, duration_ms: 7, status: 'success', error_text: null };

  test('a session key\'s row, value by value', async () => {
    const db = recorder();
    await queryLog.write(db, KEY, { ...CLIENT, sensitive: false }, FIELDS);
    expect(db.calls).toHaveLength(1);
    expect(logRows(db)).toEqual([{ api_key_id: 91, ip: '203.0.113.7', user_agent: 'unit-agent/1.0', sql_text: 'SELECT 1', params_json: '[5]', row_count: 1, duration_ms: 7, status: 'success', sensitive_key: 0, error_text: null }]);
  });

  test('a connection\'s row: the grant id under grant_id, the person\'s id nowhere in the row', async () => {
    const db = recorder();
    await queryLog.write(db, GRANT, { ...CLIENT, sensitive: true }, FIELDS);
    expect(logRows(db)).toEqual([{ grant_id: 12, ip: '203.0.113.7', user_agent: 'unit-agent/1.0', sql_text: 'SELECT 1', params_json: '[5]', row_count: 1, duration_ms: 7, status: 'success', sensitive_key: 1, error_text: null }]);
    expect(db.calls[0].params).not.toContain(6);
  });

  test('sensitive_key is the boolean handed in: true → 1, false → 0, left out → the column is not named', async () => {
    const db = recorder();
    await queryLog.write(db, KEY, { ...CLIENT, sensitive: true }, FIELDS);
    await queryLog.write(db, KEY, { ...CLIENT, sensitive: false }, FIELDS);
    await queryLog.write(db, KEY, CLIENT, FIELDS);
    const rows = logRows(db);
    expect(rows.map((r) => r.sensitive_key)).toEqual([1, 0, undefined]);
    expect(Object.keys(rows[2])).not.toContain('sensitive_key');
  });

  test('the defaults: no user agent → "unknown", one cut at 512; a missing or falsy value → NULL; no sql_text → the empty string', async () => {
    const db = recorder();
    await queryLog.write(db, KEY, { ip: undefined }, { status: 'error' });
    await queryLog.write(db, KEY, { ip: null, userAgent: 'u'.repeat(600) }, { status: 'x', params_json: 0, row_count: 0, duration_ms: 0, error_text: '' });
    await queryLog.write(db, KEY, undefined, undefined);
    const rows = logRows(db);
    expect(rows[0]).toEqual({ api_key_id: 91, ip: undefined, user_agent: 'unknown', sql_text: '', params_json: null, row_count: null, duration_ms: null, status: 'error', error_text: null });
    expect(rows[1]).toMatchObject({ ip: null, params_json: null, row_count: 0, duration_ms: 0, error_text: '' });
    expect(rows[1].user_agent).toHaveLength(512);
    expect(rows[2]).toMatchObject({ user_agent: 'unknown', sql_text: '', status: undefined });
  });

  test('an object value is stored as its JSON text', async () => {
    const db = recorder();
    await queryLog.write(db, KEY, CLIENT, { status: 'success', params_json: { ns: 'a', k: 'b' } });
    await queryLog.write(db, KEY, CLIENT, { status: 'success', params_json: {} });
    expect(logRows(db).map((r) => r.params_json)).toEqual(['{"ns":"a","k":"b"}', '{}']);
  });

  test.each([
    ['both', { apiKeyId: 91, grantId: 12, userId: 6 }],
    ['neither', {}],
    ['a null key id', { apiKeyId: null }],
    ['a grant with no user', { grantId: 12 }],
  ])('a caller that is %s: rejected, and the database is never asked', async (_what, caller) => {
    const db = recorder();
    await expect(queryLog.write(db, caller, CLIENT, FIELDS)).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
    expect(db.calls).toEqual([]);
  });

  test('a refused INSERT rejects; a database that throws outright rejects too (never a throw in the caller\'s face)', async () => {
    await expect(queryLog.write(recorder({ fail: /readonly_query_log/ }), KEY, CLIENT, FIELDS)).rejects.toThrow('unit: refused');
    const broken = { query() { throw new Error('unit: no pool'); } };
    let p;
    expect(() => { p = queryLog.write(broken, KEY, CLIENT, FIELDS); }).not.toThrow();
    await expect(p).rejects.toThrow('unit: no pool');
  });
});

describe('note — write, fire-and-forget', () => {
  const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => {});

  test('a row that lands says nothing', async () => {
    const spy = quiet();
    try {
      const db = recorder();
      expect(queryLog.note('[unit] failed:', db, GRANT, CLIENT, { status: 'success' })).toBeUndefined();
      await settle();
      expect(logRows(db)).toEqual([expect.objectContaining({ grant_id: 12, status: 'success' })]);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('a refused row, a broken database and a bad caller are each ONE console line under the tag — nothing thrown, nothing rejected', async () => {
    const spy = quiet();
    try {
      queryLog.note('[unit] failed:', recorder({ fail: /readonly_query_log/ }), KEY, CLIENT, { status: 'success' });
      queryLog.note('[unit] failed:', { query() { throw new Error('unit: no pool'); } }, KEY, CLIENT, { status: 'success' });
      queryLog.note('[unit] failed:', recorder(), {}, CLIENT, { status: 'success' });
      await settle();
      expect(spy.mock.calls.map((c) => c.join(' ')).sort()).toEqual([   // sorted: which settles first is not the point
        '[unit] failed: devTools: a caller is { apiKeyId } or { grantId, userId }',
        '[unit] failed: unit: no pool',
        '[unit] failed: unit: refused',
      ]);
    } finally { spy.mockRestore(); }
  });

  test('a value that cannot be made into a row (a BigInt, a loop, a user agent that throws): one console line, NO row, nothing thrown', async () => {
    const spy = quiet();
    try {
      const db = recorder();
      const loop = { a: 1 }; loop.self = loop;
      const hostile = { toString() { throw new Error('unit: no text'); } };
      expect(() => queryLog.note('[unit] failed:', db, KEY, CLIENT, { status: 'success', params_json: [10n] })).not.toThrow();
      expect(() => queryLog.note('[unit] failed:', db, GRANT, CLIENT, { status: 'success', params_json: loop })).not.toThrow();
      expect(() => queryLog.note('[unit] failed:', db, KEY, { ...CLIENT, userAgent: hostile }, { status: 'success' })).not.toThrow();
      expect(() => queryLog.note('[unit] failed:', null, KEY, CLIENT, { status: 'success' })).not.toThrow();
      await settle();
      expect(db.calls).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(4);
      expect(spy.mock.calls.every((c) => c[0] === '[unit] failed:' && typeof c[1] === 'string' && c[1].length > 0)).toBe(true);
      expect(spy.mock.calls.map((c) => c[1])).toEqual(expect.arrayContaining([expect.stringMatching(/BigInt/), expect.stringMatching(/circular/i), 'unit: no text']));
      // write() hands the same failures back as rejections, never a throw
      let p;
      expect(() => { p = queryLog.write(db, KEY, CLIENT, { status: 'success', params_json: [10n] }); }).not.toThrow();
      await expect(p).rejects.toThrow(/BigInt/);
      expect(db.calls).toEqual([]);
    } finally { spy.mockRestore(); }
  });
});

describe('scratch.put / remove — one body for both callers', () => {
  const ask = async (fn, caller, args, dbOpts) => {
    const db = recorder(dbOpts);
    const out = await fn({ db, caller, client: CLIENT, ...args });
    await settle();
    return { out, db, rows: logRows(db), data: db.calls.filter((c) => /rw_scratch/.test(c.sql)) };
  };

  test('put for a connection: the key\'s answer, the same statement, the log row under grant_id', async () => {
    const k = await ask(scratch.put, KEY, { ns: 'notes', k: 'one', v: '{"a":1}', meta: { by: 'unit' } });
    const g = await ask(scratch.put, GRANT, { ns: 'notes', k: 'one', v: '{"a":1}', meta: { by: 'unit' } });
    expect(g.out).toEqual({ status: 200, body: { ok: true, ns: 'notes', k: 'one', created: true, affectedRows: 1 } });
    expect(g.out).toEqual(k.out);
    expect(g.data).toEqual(k.data);
    expect(g.data[0].params).toEqual(['notes', 'one', '{"a":1}', '{"by":"unit"}']);
    expect(g.rows).toEqual([{ grant_id: 12, ip: '203.0.113.7', user_agent: 'unit-agent/1.0', sql_text: 'INSERT … ON DUPLICATE KEY UPDATE rw_scratch', params_json: '{"ns":"notes","k":"one","v_length":7,"has_meta":true}', row_count: 1, duration_ms: expect.any(Number), status: 'success', error_text: null }]);
    expect(k.rows[0]).toEqual({ ...g.rows[0], grant_id: undefined, api_key_id: 91, duration_ms: expect.any(Number) });   // each call has its own clock
    expect(Object.keys(k.rows[0])).not.toContain('grant_id');
  });

  test('remove for a connection: deleted count, the row under grant_id', async () => {
    const g = await ask(scratch.remove, GRANT, { ns: 'notes', k: 'one' }, { affectedRows: 0 });
    expect(g.out).toEqual({ status: 200, body: { ok: true, deleted: 0 } });
    expect(g.data).toEqual([{ sql: 'DELETE FROM rw_scratch WHERE ns = ? AND k = ?', params: ['notes', 'one'] }]);
    expect(g.rows).toEqual([expect.objectContaining({ grant_id: 12, sql_text: 'DELETE FROM rw_scratch WHERE ns=? AND k=?', row_count: 0, status: 'success' })]);
  });

  test.each([
    ['a dot', 'bad.ns', 'one'],
    ['a slash', 'notes', 'a/b'],
    ['65 characters', 'notes', 'k'.repeat(65)],
    ['an empty name', '', 'one'],
    ['a number', 12, 'one'],
    ['a list', 'notes', ['one']],
    ['nothing', undefined, 'one'],
  ])('a name with %s: 400 from both, logged as rejected, the table never touched', async (_what, ns, k) => {
    for (const fn of [scratch.put, scratch.remove]) {
      const g = await ask(fn, GRANT, { ns, k, v: 'x' });
      expect(g.out).toEqual({ status: 400, body: { error: 'ns and k must match [A-Za-z0-9_-]{1,64}' } });
      expect(g.data).toEqual([]);
      expect(g.rows).toEqual([expect.objectContaining({ grant_id: 12, status: 'rejected_invalid_ns_or_k' })]);
    }
  });

  test('put refuses an object or a list as the value (400, logged, nothing stored); a number, a boolean and null are stored', async () => {
    for (const v of [{ a: 1 }, [1, 2]]) {
      const g = await ask(scratch.put, GRANT, { ns: 'notes', k: 'one', v });
      expect(g.out.status).toBe(400);
      expect(g.out.body.error).toMatch(/^v must be a string, number, boolean, or null\./);
      expect(g.data).toEqual([]);
      expect(g.rows).toEqual([expect.objectContaining({ status: 'rejected_v_not_string' })]);
    }
    const stored = [];
    for (const v of [42, false, null, undefined, '']) stored.push((await ask(scratch.put, GRANT, { ns: 'notes', k: 'one', v })).data[0].params[2]);
    expect(stored).toEqual(['42', 'false', null, null, '']);
  });

  test('meta that cannot be JSON: 400, nothing stored', async () => {
    const loop = {}; loop.self = loop;
    const g = await ask(scratch.put, GRANT, { ns: 'notes', k: 'one', v: 'x', meta: loop });
    expect(g.out).toEqual({ status: 400, body: { error: 'meta must be JSON-serializable' } });
    expect(g.data).toEqual([]);
  });

  test('a table that refuses: 400 with the engine\'s words, logged as error', async () => {
    for (const fn of [scratch.put, scratch.remove]) {
      const g = await ask(fn, GRANT, { ns: 'notes', k: 'one', v: 'x' }, { fail: /rw_scratch/ });
      expect(g.out).toEqual({ status: 400, body: { error: 'unit: refused', code: null } });
      expect(g.rows).toEqual([expect.objectContaining({ grant_id: 12, status: 'error', error_text: 'unit: refused' })]);
    }
  });

  test('a caller that is neither shape is thrown at the calling code, before anything is stored or logged', async () => {
    for (const fn of [scratch.put, scratch.remove]) {
      const db = recorder();
      await expect(fn({ db, caller: { apiKeyId: 91, grantId: 12, userId: 6 }, client: CLIENT, ns: 'notes', k: 'one', v: 'x' })).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
      await expect(fn({ db, caller: undefined, client: CLIENT, ns: 'notes', k: 'one', v: 'x' })).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
      await settle();
      expect(db.calls).toEqual([]);
    }
  });
});

describe('sweeps', () => {
  function walk(dir) {
    const out = [];
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) out.push(...walk(rel));
      else if (e.name.endsWith('.js')) out.push(rel);
    }
    return out;
  }
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  /** Source without block comments and whole-line `//` comments. */
  const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const SERVER = [...['lib', 'routes', 'services', 'startup'].flatMap(walk), 'server.js'].sort();

  test('the sweep reads the server\'s files', () => {
    expect(SERVER.length).toBeGreaterThan(300);
    expect(SERVER).toEqual(expect.arrayContaining(['services/devTools/queryLog.js', 'routes/api.readonly.js', 'routes/api.scratch.js', 'routes/mcp.js']));
  });

  test('one file writes readonly_query_log: services/devTools/queryLog.js', () => {
    // an INSERT that names the table, or that is built from a constant holding its name
    const writers = SERVER.filter((f) => /INSERT\s+(?:IGNORE\s+)?INTO\s+(?:`?readonly_query_log`?|\$\{)/i.test(code(read(f))) && /readonly_query_log/.test(code(read(f))));
    expect(writers).toEqual(['services/devTools/queryLog.js']);
  });

  test('the routes that log reach it through write / note, and hand the key in themselves', () => {
    expect(code(read('routes/api.readonly.js'))).toMatch(/queryLog\.note\(\s*"\[api\.readonly\] query-log insert failed:",\s*req\.db,\s*\{ apiKeyId: req\.auth\?\.keyId \?\? null \},\s*\{ ip: ipOf\(req\), userAgent: req\.headers\["user-agent"\], sensitive: holdsSensitive\(req\) \},/);
    expect(code(read('routes/api.scratch.js'))).toMatch(/queryLog\.note\(scratch\.LOG_TAG, req\.db, callerOf\(req\), clientOf\(req\), fields\)/);
    // a child key logs as itself, never as its root (the capture's keys are all roots, so it cannot tell the two apart)
    expect(code(read('routes/api.scratch.js'))).toMatch(/const callerOf = \(req\) => \(\{ apiKeyId: req\.auth\.keyId \}\);/);
    expect(code(read('routes/mcp.js'))).toMatch(/await queryLog\.write\(\s*req\.db,\s*\{ apiKeyId: req\.auth\.keyId \},/);
  });

  test('nothing under services/devTools/ asks lib/capabilities, a tenant or a request: a permission and a pool arrive as arguments', () => {
    const files = walk('services/devTools');
    expect(files).toEqual(['services/devTools/queryLog.js', 'services/devTools/readonlySql.js', 'services/devTools/scratch.js', 'services/devTools/settings.js']);
    for (const f of files) {
      const src = code(read(f));
      expect([f, /capabilities|keyAllows|KEY_SCOPES|requireKeyScope|req\.auth/.test(src)]).toEqual([f, false]);
      // P1c-2b: whose database it is, is the caller's to say — no tenant module, no pool module, no request
      expect([f, (src.match(/require\(\s*['"`][^'"`]*['"`]\s*\)/g) || []).filter((r) => /lib\/tenant|platformDb|loopbackTenant|operatorNotice|auth\.readonly|auth\.mcp|startup\//.test(r))]).toEqual([f, []]);
      expect([f, /req\.tenant|\.tenant\b|currentOrOnly|getRoDb|getDb\(|\breq\b/.test(src)]).toEqual([f, false]);
    }
  });
});
