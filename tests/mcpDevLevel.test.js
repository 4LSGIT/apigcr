// tests/mcpDevLevel.test.js
//
/**
 * MCP OAuth P1c-3a — the developer level is BUILT and NOT OFFERED.
 *
 * What this file pins, on the real modules and on source:
 *   - `dev` is OUT of the one list of shipped levels (lib/mcpLevels.js), and
 *     that module offers no way to change the answer but an edit to it;
 *   - who may hold the level is one function, on a users row read now;
 *   - every reader asks `mcpLevels.isShipped(` on the module object, so the
 *     answer can never be a stale copy — and nothing spells its own list;
 *   - services/devTools/queryLog.begin: a session key's row is written where
 *     it always was (beside the answer, never awaited); a connection's row is
 *     written FIRST and a row that cannot be written refuses the call;
 *   - the mail for a level added to a connection says so.
 *
 * The level's clock, its per-call judgement and the tools on a real engine:
 * tests/mcpDevLevel.mysql.test.js. The tools through /mcp:
 * tests/mcpDevTools.test.js. The tick: tests/mcpDevConsent.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** The file without its comments — a pin is on code, never on a sentence about it. */
const code = (rel) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

describe('lib/mcpLevels.js — the one list', () => {
  const levels = require('../lib/mcpLevels');

  test('dev is NOT shipped: the list is exactly [read], frozen', () => {
    expect(levels.LEVELS_SHIPPED).toEqual(['read']);
    expect(Object.isFrozen(levels.LEVELS_SHIPPED)).toBe(true);
    expect(levels.LEVELS_SHIPPED.includes('dev')).toBe(false);
    expect(levels.DEV).toBe('dev');
    expect(levels.isShipped('dev')).toBe(false);
    expect(levels.isShipped('read')).toBe(true);
  });

  test('isShipped answers only an exact name in text', () => {
    for (const v of ['READ', ' read', 'read ', '', 'act', 'root', null, undefined, 0, 1, true, ['read'], { toString: () => 'read' }]) {
      expect(levels.isShipped(v)).toBe(false);
    }
  });

  test('nothing but the source decides: no setting, no environment, no setter, nothing mutable exported', () => {
    expect(Object.keys(levels).sort()).toEqual(['DEV', 'LEVELS_SHIPPED', 'isShipped', 'mayHoldDev']);
    const src = code('lib/mcpLevels.js');
    expect(src).not.toMatch(/process\.env/);
    expect(src).not.toMatch(/app_settings|firmConfig|settings/i);
    expect(src).not.toMatch(/\blet\b|\.push\(|\.splice\(/);
    expect(src.match(/require\(/g)).toEqual(['require(']);                       // auth.superuser, lazily — nothing else
    expect(src).toContain("const LEVELS_SHIPPED = Object.freeze(['read']);");
    expect(() => { 'use strict'; levels.LEVELS_SHIPPED.push('dev'); }).toThrow(TypeError);
    expect(levels.isShipped('dev')).toBe(false);
  });

  test('mayHoldDev: the superuser role on an authorized row — and only a row', () => {
    const yes = [
      { user_auth: 'authorized', roles: 'it,admin,staff,su' },
      { user_auth: 'authorized', roles: ['su'] },
      { user_auth: 'authorized - SU', roles: 'su' },
    ];
    const no = [
      { user_auth: 'authorized', roles: 'it,admin,staff' },
      { user_auth: 'authorized', roles: 'superuser' },                     // a role that only starts like it
      { user_auth: 'authorized', roles: '' },
      { user_auth: 'authorized' },
      { user_auth: 'unauthorized', roles: 'su' },                          // disabled: the role is not enough
      { user_auth: '', roles: 'su' },
      { roles: 'su' },
      null, undefined, 'su', 6, true, [],
    ];
    for (const row of yes) expect([row, levels.mayHoldDev(row)]).toEqual([row, true]);
    for (const row of no) expect([row, levels.mayHoldDev(row)]).toEqual([row, false]);
  });

  test('mayHoldDev is rowIsSuperuser today — the one edit when the power becomes a capability', () => {
    expect(code('lib/mcpLevels.js')).toContain("return require('./auth.superuser').rowIsSuperuser(row) === true;");
  });
});

describe('the readers ask the module, each time', () => {
  // [file, how many times it asks isShipped]
  const READERS = [
    ['services/mcpOauthTokens.js', 3],          // resolveAccess, devState, tickDev
    ['services/mcp/grantTools.js', 3],          // offered, the listing's note, whoami's note
    ['routes/api.mcpOauthConsent.js', 1],       // consent-dev
    ['routes/api.mcpOauthConnections.js', 1],   // the narrowing route
  ];
  test.each(READERS)('%s asks mcpLevels.isShipped( %i time(s), and keeps no copy of the function', (file, n) => {
    const src = code(file);
    expect((src.match(/mcpLevels\.isShipped\(/g) || []).length).toBe(n);
    expect((src.match(/isShipped/g) || []).length).toBe(n);                      // never destructured, never aliased
    expect(src).toMatch(/const mcpLevels = require\('(\.\.\/)+lib\/mcpLevels'\);/);
  });

  test('no file spells its own list of shipped levels', () => {
    const files = ['routes/mcpOauth.js', 'routes/api.mcpOauthConsent.js', 'routes/api.mcpOauthConnections.js', 'routes/mcp.js', 'lib/auth.mcp.js', 'services/mcp/grantTools.js', 'services/mcpOauthTokens.js'];
    for (const f of files) expect([f, /LEVELS_SHIPPED\s*=\s*(Object\.freeze\()?\[/.test(code(f))]).toEqual([f, false]);
    expect(code('routes/mcpOauth.js')).toContain("const { LEVELS_SHIPPED } = require('../lib/mcpLevels');");
    expect(require('../routes/mcpOauth').LEVELS_SHIPPED).toBe(require('../lib/mcpLevels').LEVELS_SHIPPED);
  });

  test('plain consent leaves dev out whatever the list says; the gate asks all three of the level on every request', () => {
    expect(code('routes/api.mcpOauthConsent.js')).toContain('const CONSENT_LEVELS = Object.freeze(LEVELS_SHIPPED.filter((l) => l !== mcpLevels.DEV));');
    expect(code('services/mcpOauthTokens.js')).toContain(
      'const levels = LEVELS.filter((l) => live.includes(l) && (l !== mcpLevels.DEV || (mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev(u))));');
  });

  test('the developer calls are handed to a request only when the gate found the level live, and the tier is written there', () => {
    const src = code('routes/mcp.js');
    expect(src).toContain("...(levels.includes('dev') ? { dev: devCalls(req) } : {}),");
    expect((src.match(/devCalls\(/g) || []).length).toBe(2);                     // its definition and that one line
    expect((src.match(/sensitive: true/g) || []).length).toBe(3);                // sql, settings, the review reads' log row
  });
});

describe('who writes mcp_grant_levels', () => {
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (
    e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));
  const FILES = [...['lib', 'routes', 'services', 'startup', 'scripts'].flatMap(walk), 'server.js'];
  const WRITE = /\b(INSERT\s+(?:IGNORE\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+`?mcp_grant_levels`?[^\n]*/gi;
  const flatLine = (t) => t.replace(/\s+/g, ' ').trim();

  test('four statements, all in services/mcpOauthTokens.js — and the only one that can make a developer row is tickDev\'s', () => {
    const found = FILES.flatMap((f) => (read(f).match(WRITE) || []).map((m) => [f, flatLine(m)]));
    expect(found).toEqual([
      // removeLevel and tickDev's re-tick change a row that exists, found by its id under the grant's lock
      ['services/mcpOauthTokens.js', 'UPDATE mcp_grant_levels'],
      // tickDev: the one INSERT of a developer row
      ['services/mcpOauthTokens.js', "INSERT INTO mcp_grant_levels (grant_id, level, granted_at, granted_by, expires_at) VALUES (?, 'dev', UTC_TIMESTAMP(), ?, UTC_TIMESTAMP() + INTERVAL ? DAY)`,"],
      ['services/mcpOauthTokens.js', 'UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE id = ?`, [l.id]);'],
      // approveRequest: the levels of an approval, never with an end date — and it refuses `dev` before it gets here
      ['services/mcpOauthTokens.js', 'INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, ?, ?, NULL)`,'],
    ]);
    expect(FILES.length).toBeGreaterThan(300);                                   // the walk found the tree
    // no file builds the table's name another way
    for (const f of FILES) if (f !== 'services/mcpOauthTokens.js' && f !== 'lib/sqlGuard.js' && f !== 'scripts/mcpOauthP1a1Migrate.js') expect([f, /mcp_grant_levels/.test(code(f))]).toEqual([f, false]);
  });

  test('each writer is inside the function it belongs to; an approval refuses the level before any statement', () => {
    const src = read('services/mcpOauthTokens.js');
    const body = (name) => { const i = src.indexOf(`async function ${name}(`); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf('\n}\n', i)); };
    const writes = (name) => (body(name).match(WRITE) || []).length;
    expect([writes('tickDev'), writes('removeLevel'), writes('approveRequest')]).toEqual([2, 1, 1]);
    const approve = body('approveRequest');
    const refusal = approve.indexOf("if (levels.includes(mcpLevels.DEV)) return refuse('levels');");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(approve.indexOf('withTransaction('));
    expect(approve).not.toMatch(/DEV_DAYS|'dev'/);
  });
});

describe('services/devTools/queryLog.begin', () => {
  const queryLog = require('../services/devTools/queryLog');
  const CLIENT = { ip: '203.0.113.7', userAgent: 'unit/1.0', sensitive: true };
  const FIELDS = { sql_text: 'SELECT 1', params_json: [] };
  let errors;
  beforeEach(() => { errors = []; jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); }); });
  afterEach(() => { jest.restoreAllMocks(); });
  const dbOf = (answer) => {
    const calls = [];
    return { calls, query: jest.fn(async (sql, params) => { calls.push([String(sql).replace(/\s+/g, ' ').trim(), params]); return answer(String(sql), calls.length); }) };
  };
  const tick = () => new Promise((r) => setImmediate(r));

  test('a session key: nothing is written at begin; end writes the ONE row, with both sets of fields, and is not a promise', async () => {
    const db = dbOf(() => [{ insertId: 5 }]);
    const entry = await queryLog.begin('[t]', db, { apiKeyId: 91 }, CLIENT, FIELDS);
    expect(entry.ok).toBe(true);
    expect(db.calls).toEqual([]);
    expect(entry.end({ row_count: 2, duration_ms: 9, status: 'success' })).toBeUndefined();
    await tick();
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0][0]).toMatch(/^INSERT INTO readonly_query_log \(api_key_id, /);
    expect(db.calls[0][1]).toEqual(expect.arrayContaining([91, 'SELECT 1', 2, 9, 'success']));
    expect(db.calls[0][1]).not.toContain('started');
  });

  test('a session key whose row is refused is still answered: one console line, nothing thrown', async () => {
    const db = dbOf(() => { throw new Error('made-up: no such column'); });
    const entry = await queryLog.begin('[t]', db, { apiKeyId: 91 }, CLIENT, FIELDS);
    expect(entry.ok).toBe(true);
    expect(entry.end({ status: 'success' })).toBeUndefined();
    await tick();
    expect(errors).toEqual(['[t] made-up: no such column']);
  });

  test('a connection: the row is written FIRST, at started, under grant_id; end closes that row by its id', async () => {
    const db = dbOf((sql) => (/^INSERT/.test(sql.trim()) ? [{ insertId: 77 }] : [{ affectedRows: 1 }]));
    const entry = await queryLog.begin('[t]', db, { grantId: 41, userId: 7 }, CLIENT, FIELDS);
    expect(entry.ok).toBe(true);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0][0]).toMatch(/^INSERT INTO readonly_query_log \(grant_id, /);
    expect(db.calls[0][1]).toEqual(expect.arrayContaining([41, 'SELECT 1', 'started']));
    const closed = entry.end({ row_count: 3, duration_ms: 12, status: 'success' });
    expect(closed).toBeInstanceOf(Promise);
    expect(await closed).toBeUndefined();
    expect(db.calls[1]).toEqual(['UPDATE readonly_query_log SET row_count = ?, duration_ms = ?, status = ?, error_text = ? WHERE id = ?', [3, 12, 'success', null, 77]]);
  });

  test.each([
    ['the engine refuses the row', () => { throw new Error('made-up: Unknown column grant_id'); }, '[t] made-up: Unknown column grant_id'],
    ['the insert reports no id', () => [{ insertId: 0 }], '[t] readonly_query_log: the row was not written'],
    ['the insert answers nothing', () => [undefined], '[t] readonly_query_log: the row was not written'],
  ])('a connection whose row cannot be written is REFUSED (%s): 503 NOT_LOGGED, nothing to close', async (_what, answer, line) => {
    const db = dbOf(answer);
    const entry = await queryLog.begin('[t]', db, { grantId: 41, userId: 7 }, CLIENT, FIELDS);
    expect(entry).toEqual({ ok: false, refusal: { status: 503, body: { error: 'This call could not be logged, so it was not run. Try again; if it keeps failing, tell IT.', code: 'NOT_LOGGED' } } });
    expect(entry.end).toBeUndefined();
    expect(db.calls).toHaveLength(1);
    expect(errors).toEqual([line]);
    // the refusal is a copy: a caller that changes it changes nobody else's
    entry.refusal.body.code = 'changed';
    expect(queryLog.NOT_LOGGED.body.code).toBe('NOT_LOGGED');
  });

  test('a connection\'s close that fails never rejects: the work is done, the row stays at started, one console line', async () => {
    const db = dbOf((sql) => { if (/^INSERT/.test(sql.trim())) return [{ insertId: 78 }]; throw new Error('made-up: gone away'); });
    const entry = await queryLog.begin('[t]', db, { grantId: 41, userId: 7 }, CLIENT, FIELDS);
    await expect(entry.end({ status: 'success' })).resolves.toBeUndefined();
    expect(errors).toEqual(['[t] made-up: gone away']);
  });

  test('a caller of neither shape rejects before anything is written', async () => {
    const db = dbOf(() => [{ insertId: 1 }]);
    for (const caller of [null, {}, { apiKeyId: 91, grantId: 41, userId: 7 }, { grantId: 41 }, { grantId: '41', userId: 7 }]) {
      await expect(queryLog.begin('[t]', db, caller, CLIENT, FIELDS)).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
    }
    expect(db.calls).toEqual([]);
  });

  test('every body that runs something opens its row first and stops on a refusal', () => {
    // [file, how many execution paths]
    for (const [file, n] of [['services/devTools/readonlySql.js', 1], ['services/devTools/settings.js', 1], ['services/devTools/scratch.js', 2]]) {
      const src = code(file);
      expect([file, (src.match(/await queryLog\.begin\(/g) || []).length]).toEqual([file, n]);
      expect([file, (src.match(/if \(!entry\.ok\) return entry\.refusal;/g) || []).length]).toEqual([file, n]);
    }
  });
});

describe('the mail for a level added to a connection', () => {
  const { bodyOf } = require('../services/mcpOauthNotice');
  const G = { grantId: 12, userId: 6, username: 'root.person', clientId: 'https://ai.example.test/client.json', clientName: 'Example AI', redirectUri: 'https://ai.example.test/cb', host: 'app.example.test' };

  test('widened: it says more access was given, what was added, and for how long', () => {
    const body = bodyOf({ ...G, levels: ['dev'], widened: true });
    expect(body.split('\n')[0]).toBe('root.person gave an AI app\'s connection to YisraCase more access.');
    expect(body).toContain('What was added: dev (developer tools: read-only SQL over the whole database, for 30 days)');
    expect(body).not.toContain('What it may do');
    expect(body).toContain('Connection number: 12');
    expect(body).toContain('If this was not you, or you did not mean to: tell IT now.');
  });

  test('a new connection reads as it did', () => {
    const body = bodyOf({ ...G, levels: ['read'] });
    expect(body.split('\n')[0]).toBe('root.person connected an AI app to YisraCase.');
    expect(body).toContain('What it may do: read');
    expect(body).not.toContain('What was added');
  });
});
