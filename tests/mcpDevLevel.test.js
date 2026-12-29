// tests/mcpDevLevel.test.js
//
/**
 * MCP OAuth P1c-3a / P1c-3b — the developer level: built, and OFFERED since
 * P1c-3b put it on the one list.
 *
 * What this file pins, on the real modules and on source:
 *   - `dev` is ON the one list of shipped levels (lib/mcpLevels.js) — one
 *     line, and that module offers no way to change the answer but an edit
 *     to it;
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

  test('dev IS shipped: the list is exactly [read, write, dev], frozen — and no level whose tools are not built is on it', () => {
    expect(levels.LEVELS_SHIPPED).toEqual(['read', 'write', 'dev']);   // write since P3 (tests/mcpWriteAllow.test.js)
    expect(Object.isFrozen(levels.LEVELS_SHIPPED)).toBe(true);
    expect(levels.DEV).toBe('dev');
    expect(levels.isShipped('dev')).toBe(true);
    expect(levels.isShipped('read')).toBe(true);
    for (const l of ['send', 'su', 'root']) expect([l, levels.isShipped(l)]).toEqual([l, false]);
  });

  test('isShipped answers only an exact name in text', () => {
    for (const v of ['READ', ' read', 'read ', 'DEV', 'dev ', ' dev', 'developer', '', 'act', 'root', null, undefined, 0, 1, true, ['read'], ['dev'], { toString: () => 'read' }, { toString: () => 'dev' }]) {
      expect(levels.isShipped(v)).toBe(false);
    }
  });

  test('nothing but the source decides: no setting, no environment, no setter, nothing mutable exported', () => {
    expect(Object.keys(levels).sort()).toEqual(['DEV', 'LEVELS_SHIPPED', 'WRITE', 'isShipped', 'mayHoldDev']);
    const src = code('lib/mcpLevels.js');
    expect(src).not.toMatch(/process\.env/);
    expect(src).not.toMatch(/app_settings|firmConfig|settings/i);
    expect(src).not.toMatch(/\blet\b|\.push\(|\.splice\(/);
    expect(src.match(/require\(/g)).toEqual(['require(']);                       // auth.superuser, lazily — nothing else
    expect(src).toContain("const LEVELS_SHIPPED = Object.freeze(['read', 'write', 'dev']);");
    expect(() => { 'use strict'; levels.LEVELS_SHIPPED.push('send'); }).toThrow(TypeError);
    expect(levels.isShipped('send')).toBe(false);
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
    ['services/mcpOauthTokens.js', 9],          // resolveAccess, devState, tickDev; the list's levels, the week-before warning, the scope a token answer states — and, of `write` (P3): resolveAccess, the stated scope, writeState
    ['services/mcp/grantTools.js', 4],          // offered, the listing's note, whoami's note — and the write note (P3)
    ['routes/api.mcpOauthConsent.js', 4],       // consent-dev; what the consent pane is told (devLater) — and, of `write` (P3): the pane's levels, the consent itself
    ['routes/api.mcpOauthConnections.js', 3],   // the narrowing route; what the page is told (me.mayHoldDev) — and writeEnabled (P3)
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
      '&& (l !== mcpLevels.DEV || (mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev(u)))');
    // and of `write` (P3): shipped, and the firm's switch read on that request
    expect(code('services/mcpOauthTokens.js')).toContain('const writeOn = live.includes(mcpLevels.WRITE) && mcpLevels.isShipped(mcpLevels.WRITE) && await writeEnabled(db) === true;');
    expect(code('services/mcpOauthTokens.js')).toContain('&& (l !== mcpLevels.WRITE || writeOn));');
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

  test('seven statements, all in services/mcpOauthTokens.js — and the only one that can make a developer row is tickDev\'s', () => {
    const found = FILES.flatMap((f) => (read(f).match(WRITE) || []).map((m) => [f, flatLine(m)]));
    expect(found).toEqual([
      // removeLevel and tickDev's re-tick change a row that exists, found by its id under the grant's lock
      ['services/mcpOauthTokens.js', 'UPDATE mcp_grant_levels'],
      // tickDev: the one INSERT of a developer row
      ['services/mcpOauthTokens.js', "INSERT INTO mcp_grant_levels (grant_id, level, granted_at, granted_by, expires_at) VALUES (?, 'dev', UTC_TIMESTAMP(), ?, UTC_TIMESTAMP() + INTERVAL ? DAY)`,"],
      ['services/mcpOauthTokens.js', 'UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE id = ?`, [l.id]);'],
      // the week-before warning's mark, taken and given back: expiry_warned_at and nothing else
      ['services/mcpOauthTokens.js', 'UPDATE mcp_grant_levels SET expiry_warned_at = UTC_TIMESTAMP()'],
      ['services/mcpOauthTokens.js', 'UPDATE mcp_grant_levels SET expiry_warned_at = NULL'],
      // approveRequest: the levels of an approval, never with an end date — and it refuses `dev` before it gets here
      ['services/mcpOauthTokens.js', 'INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, ?, ?, NULL)`,'],
      // approveForAi (AI user B1): the same statement for a connection that acts as an AI user — its levels were judged by approveRequest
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
    expect([writes('tickDev'), writes('removeLevel'), writes('approveRequest'), writes('approveForAi'), writes('claimDevWarning'), writes('releaseDevWarning')]).toEqual([2, 1, 1, 1, 1, 1]);
    // the warning's two statements set its own mark and no other column: not the clock, not the removal, not who ticked it
    for (const name of ['claimDevWarning', 'releaseDevWarning']) {
      const set = /SET ([\s\S]*?)\n\s*WHERE/.exec(body(name))[1].trim();
      expect([name, /^expiry_warned_at = (UTC_TIMESTAMP\(\)|NULL)$/.test(set)]).toEqual([name, true]);
    }
    const approve = body('approveRequest');
    const refusal = approve.indexOf("if (levels.includes(mcpLevels.DEV)) return refuse('levels');");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(approve.indexOf('withTransaction('));
    expect(approve).not.toMatch(/DEV_DAYS|'dev'/);
    // AI user B1: approveForAi is called from approveRequest alone, after that refusal and after the AI levels' own
    expect(body('approveForAi')).not.toMatch(/DEV_DAYS|'dev'/);
    expect(src.match(/approveForAi\(/g)).toHaveLength(2);
    const aiRefusal = approve.indexOf("if (!levels.every((l) => AI_LEVELS.includes(l))) return refuse('levels');");
    expect(aiRefusal).toBeGreaterThan(refusal);
    expect(aiRefusal).toBeLessThan(approve.indexOf('withTransaction('));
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
    // everything the level opens is named — the SQL with its sensitive tables, the settings, the scratch notes with their writes — and for how long
    expect(body).toContain('What was added: dev (developer tools, for 30 days: read-only SQL over the whole database, the sensitive tables included — audit logs, AI call records, everyone\'s Casey chats; '
      + 'reading the settings; and scratch notes in any namespace — read, write and delete)');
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

describe('the mail a week before the developer level ends (P1c-3b)', () => {
  // The job that decides who is mailed, and the mark, on a real engine: tests/mcpDevWarn.mysql.test.js.
  const W = { levelId: 3, grantId: 12, userId: 6, username: 'root.person', email: 'root.person@outside.example.test', host: 'app.example.test',
    clientId: 'https://ai.example.test/client.json', clientName: 'Example AI', redirectUri: 'https://ai.example.test/cb', endsUtc: '2031-01-02 03:04', hoursLeft: 30, expiresKey: '2031-01-02 03:04:05' };
  afterEach(() => { jest.restoreAllMocks(); jest.resetModules(); jest.dontMock('../services/emailService'); jest.dontMock('../lib/tenantDefaults'); jest.dontMock('../lib/firmConfig'); });

  test('the body: when it ends, which connection, how to keep it, what happens otherwise — a stranger\'s text on one line, nothing secret', () => {
    const { devExpiryBodyOf } = require('../services/mcpOauthNotice');
    const body = devExpiryBodyOf({ ...W, redirectUri: 'https://ai.example.test/cb\r\nBcc: x@example.test', clientName: 'Evil\nSubject: hi' });
    expect(body.split('\n')).toEqual([
      'The developer tools on one of your AI app connections to YisraCase end in 1 day: 2031-01-02 03:04 UTC.',
      '',
      'Sends the person back to: https://ai.example.test/cb Bcc: x@example.test',
      "App's address:            https://ai.example.test/client.json",
      "App's own name (unverified): Evil Subject: hi",
      'YisraCase address: app.example.test',
      'Connection number: 12',
      '',
      'To keep them: open YisraCase, go to AI connections, and choose "Renew for 30 days" on that connection. You will be asked for your password. Nothing has to be connected again.',
      'If you do nothing, only the developer tools stop on that date. The connection and its other tools go on working.',
    ]);
    for (const [hours, said] of [[0, 'in less than a day'], [23, 'in less than a day'], [24, 'in 1 day'], [47, 'in 1 day'], [48, 'in 2 days'], [167, 'in 6 days'], [168, 'in 7 days']]) {
      expect([hours, devExpiryBodyOf({ ...W, hoursLeft: hours }).split('\n')[0]]).toEqual([hours, `The developer tools on one of your AI app connections to YisraCase end ${said}: 2031-01-02 03:04 UTC.`]);
    }
    expect(body).not.toMatch(/2031-01-02 03:04:05|yco[car]_|password_hash/);
    expect(devExpiryBodyOf({ grantId: 5, hoursLeft: 3, endsUtc: '2031-01-02 03:04' })).toContain("App's own name (unverified): (none given)");
  });

  test('sent to the holder alone, awaited: true when handed over; false with no address or no sender, and then nothing is sent; a failure throws', async () => {
    const sendEmail = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/emailService', () => ({ sendEmail }));
    const db = { name: 'the handle given' };
    let N = require('../services/mcpOauthNotice');
    expect(await N.sendDevExpiryWarning(db, W)).toBe(true);
    expect(sendEmail.mock.calls).toEqual([[db, { from: expect.any(String), to: 'root.person@outside.example.test', subject: 'The developer tools on your AI app connection end soon', text: N.devExpiryBodyOf(W), sent_by: 0 }]]);
    for (const email of [null, undefined, '']) expect(await N.sendDevExpiryWarning(db, { ...W, email })).toBe(false);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    sendEmail.mockRejectedValueOnce(new Error('relay down'));
    await expect(N.sendDevExpiryWarning(db, W)).rejects.toThrow('relay down');

    // a tenant that names no sender: nothing is sent, and the caller is told so
    jest.resetModules();
    const send2 = jest.fn(async () => ({ ok: true }));
    jest.doMock('../services/emailService', () => ({ sendEmail: send2 }));
    jest.doMock('../lib/firmConfig', () => ({ ...jest.requireActual('../lib/firmConfig'), cfg: () => undefined }));
    jest.doMock('../lib/tenantDefaults', () => ({ ...jest.requireActual('../lib/tenantDefaults'), implicitOnly: () => null }));
    N = require('../services/mcpOauthNotice');
    expect(await N.sendDevExpiryWarning(db, W)).toBe(false);
    expect(send2).not.toHaveBeenCalled();
  });

  test('the job: claim, send, and a release only when the mail was not handed over — in that order, row by row', async () => {
    const order = [];
    const tokens = require('../services/mcpOauthTokens');
    const notice = require('../services/mcpOauthNotice');
    const rows = [{ ...W, levelId: 1, grantId: 11 }, { ...W, levelId: 2, grantId: 12 }, { ...W, levelId: 3, grantId: 13 }, { ...W, levelId: 4, grantId: 14, expiresKey: 'K4' }, { ...W, levelId: 5, grantId: 15, expiresKey: 'K5' }];
    jest.spyOn(tokens, 'devExpiring').mockResolvedValue(rows);
    jest.spyOn(tokens, 'claimDevWarning').mockImplementation(async (_db, id) => { order.push(`claim ${id}`); return id !== 2; });      // 2: another run has it
    jest.spyOn(tokens, 'releaseDevWarning').mockImplementation(async (_db, id, key) => { order.push(`release ${id} ${key}`); return true; });
    jest.spyOn(notice, 'sendDevExpiryWarning').mockImplementation(async (_db, w) => {
      order.push(`send ${w.levelId}`);
      if (w.levelId === 4) throw new Error('relay down');
      return w.levelId === 5 ? false : true;
    });
    const errors = [];
    jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); });
    const { warnDevExpiry } = require('../services/mcpOauthSweep');
    expect(await warnDevExpiry({})).toEqual({ dev_expiry_warned: 2, dev_expiry_not_mailed: 2 });
    expect(order).toEqual(['claim 1', 'send 1', 'claim 2', 'claim 3', 'send 3', 'claim 4', 'send 4', 'release 4 K4', 'claim 5', 'send 5', 'release 5 K5']);
    expect(errors).toEqual([expect.stringContaining('connection 14 was not sent: relay down')]);
    // an answer that is not exactly true is not "sent"
    order.length = 0;
    notice.sendDevExpiryWarning.mockImplementation(async () => ({ ok: true }));
    expect(await warnDevExpiry({})).toEqual({ dev_expiry_warned: 0, dev_expiry_not_mailed: 4 });
  });
});
