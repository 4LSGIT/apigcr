// lib/roGrants.js — the parts that are plain functions, and reconcile /
// reconcileSoon on pools that answer from a script. What the ENGINE does with
// a grant is the twin's subject (tests/roGrants.mysql.test.js): nothing here
// can say a table is refused.
'use strict';

const fs = require('fs');
const path = require('path');

const mockAlert = jest.fn();
const mockSink = { sink: 'platform' };
jest.mock('../lib/alerting', () => ({ alert: (...a) => mockAlert(...a) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => mockSink, codeOf: jest.requireActual('../lib/platformDb').codeOf }));

const { SECRET_TABLES, SENSITIVE_TABLES } = require('../lib/sqlGuard');
const ro = require('../lib/roGrants');

const RO = "'ro'@'%'";
const pic = (tables, { secretColumns = {}, settingsLike = {}, views = {} } = {}) => ({ db: 'd', user: 'app@%', tables, secretColumns, settingsLike, views });

describe('what is withheld', () => {
  test('SECRET_TABLES less app_settings — exactly these five', () => {
    expect([...ro.WITHHELD].sort()).toEqual(['app_settings_versions', 'email_ingest_sources', 'mcp_auth_requests', 'mcp_tokens', 'user_secrets']);
    expect([...ro.WITHHELD, ...ro.TEXT_CHECK_ONLY].sort()).toEqual([...SECRET_TABLES].sort());
    expect(ro.TEXT_CHECK_ONLY).toEqual(['app_settings']);
    expect(ro.LOOKALIKE_COLUMNS).toEqual(['password_hash', 'reset_token', 'reset_expires', 'token_hash', 'successor_enc', 'request_hash', 'api_key', 'setting_key']);
    for (const l of [ro.WITHHELD, ro.TEXT_CHECK_ONLY, ro.LOOKALIKE_COLUMNS, ro.KNOWN_COLUMNS]) expect(Object.isFrozen(l)).toBe(true);
  });

  // ref/database.sql is the live schema: the columns named here are real, and no other table is caught by one.
  test('against the schema: every withheld table holds a LOOKALIKE_COLUMNS column, and every other holder is a reviewed one', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const holders = {};
    const settingsLike = [];
    for (const m of sql.matchAll(/^CREATE TABLE `(\w+)` \(\n([\s\S]*?)\n\) ENGINE/gm)) {
      const all = [...m[2].matchAll(/^ {2}`(\w+)` /gm)].map((c) => c[1]);
      if (m[1].startsWith('app_settings') || all.includes('is_secret') || (all.includes('key') && all.includes('value'))) settingsLike.push(m[1]);
      const cols = all.filter((c) => ro.LOOKALIKE_COLUMNS.includes(c));
      if (cols.length) holders[m[1]] = cols;
    }
    delete holders.users;      // until its three old columns are dropped (ref/plans.md); the provision script refuses before that
    const found = Object.values(holders).flat();
    for (const c of ro.LOOKALIKE_COLUMNS) expect([c, found.includes(c)]).toEqual([c, true]);
    const others = Object.fromEntries(Object.entries(holders).filter(([t]) => !ro.WITHHELD.includes(t)));
    expect(others).toEqual(ro.KNOWN_COLUMNS);
    // nothing but the settings and their history has the shape of the settings: the rule withholds no ordinary table
    expect(settingsLike).toEqual(['app_settings', 'app_settings_versions']);
    for (const t of ro.WITHHELD) expect([t, !!holders[t]]).toEqual([t, true]);
    // a reviewed exception is still behind the sensitive tier
    for (const t of Object.keys(ro.KNOWN_COLUMNS)) expect(SENSITIVE_TABLES).toContain(t);
  });
});

describe('classify', () => {
  test('listed tables whatever their case; a copy by its column; the reviewed column only', () => {
    const c = ro.classify(pic(['app_settings', 'cases', 'cta_links', 'MCP_Tokens', 'user_secrets', 'users', 'users_bak'], {
      secretColumns: { user_secrets: ['password_hash'], users_bak: ['Reset_Token'], cta_links: ['password_hash'] },
    }));
    expect(c.tables).toEqual(['app_settings', 'cases', 'cta_links', 'users']);
    expect(c.withheld).toEqual([{ name: 'MCP_Tokens', why: 'listed' }, { name: 'user_secrets', why: 'listed' }, { name: 'users_bak', why: 'column Reset_Token' }]);
    // the exception is the column, not the table
    expect(ro.classify(pic(['cta_links'], { secretColumns: { cta_links: ['password_hash', 'reset_token'] } })).withheld).toEqual([{ name: 'cta_links', why: 'column reset_token' }]);
  });

  test('what looks like the settings table: by its name, by is_secret beside a value, a view of it — not app_settings itself', () => {
    const c = ro.classify(pic(['app_settings', 'App_Settings_old', 'app_settingsx', 'prefs', 'v_set', 'v_hist', 'kv'], {
      settingsLike: { app_settings: ['is_secret', 'key'], prefs: ['is_secret'], kv: ['key'] },
      views: { v_set: 'select `d`.`app_settings`.`value` AS `v` from `d`.`app_settings`', v_hist: 'select 1 from `d`.`app_settings_versions`' },
    }));
    expect(c.tables).toEqual(['app_settings', 'app_settingsx']);
    expect(Object.fromEntries(c.withheld.map((w) => [w.name, w.why]))).toEqual({
      App_Settings_old: 'named like app_settings', prefs: 'is_secret beside a value', kv: 'key beside a value', v_set: 'view of app_settings', v_hist: 'view of app_settings_versions',
    });
    // a reviewed table is named by that column, as the alert says
    const both = pic(['prefs'], { settingsLike: { prefs: ['is_secret', 'key'] } });
    expect(ro.classify(both, { prefs: ['is_secret', 'key'] }).withheld).toEqual([]);
    expect(ro.classify(both, { prefs: ['is_secret'] }).withheld).toEqual([{ name: 'prefs', why: 'key beside a value' }]);
  });

  test('a view of a withheld table, of a withheld view, of a look-alike; one that cannot be read; not one that only resembles', () => {
    const c = ro.classify(pic(['a_top', 'b_mid', 'c_base', 'copy', 'dark', 'fine', 'gone', 'user_secrets', 'v_copy'], {
      secretColumns: { copy: ['token_hash'] },
      views: {
        a_top: 'select `d`.`b_mid`.`x` AS `x` from `d`.`b_mid`',        // alphabetically before what it reads
        b_mid: 'select `d`.`c_base`.`x` AS `x` from `d`.`c_base`',
        c_base: 'select `d`.`User_Secrets`.`password_hash` AS `x` from `d`.`User_Secrets`',
        dark: '',
        fine: 'select `d`.`user_secrets_note`.`x` AS `x` from `d`.`user_secrets_note`',
        gone: 'select `d`.`mcp_tokens`.`id` AS `id` from `d`.`mcp_tokens`',   // the table is not there; the view is
        v_copy: 'select 1 AS `1` from `d`.`copy`',
      },
    }));
    expect(c.tables).toEqual(['fine']);
    expect(Object.fromEntries(c.withheld.map((w) => [w.name, w.why]))).toEqual({
      a_top: 'view of b_mid', b_mid: 'view of c_base', c_base: 'view of user_secrets', copy: 'column token_hash',
      dark: 'view whose definition cannot be read', gone: 'view of mcp_tokens', user_secrets: 'listed', v_copy: 'view of copy',
    });
  });
});

describe('parseGrants', () => {
  test('database-wide (as stored), table, column and GRANT OPTION; everything else is "other"', () => {
    const odd = [
      'GRANT SELECT ON *.* TO `ro`@`%`',
      'GRANT USAGE ON *.* TO `ro`@`%` WITH GRANT OPTION',
      'GRANT SELECT ON `other`.* TO `ro`@`%`',
      'GRANT SELECT ON `my%`.* TO `ro`@`%`',
      'GRANT SELECT ON `other`.`my_db` TO `ro`@`%`',
      'GRANT EXECUTE ON PROCEDURE `my_db`.`p` TO `ro`@`%`',
      'GRANT `r`@`%` TO `ro`@`%`',
    ];
    expect(ro.parseGrants([
      'GRANT USAGE ON *.* TO `ro`@`%`',
      'GRANT SELECT ON `my\\_db`.* TO `ro`@`%`',
      'GRANT ALL PRIVILEGES ON `my_db`.* TO `ro`@`%` WITH GRANT OPTION',
      'GRANT SELECT ON `my_db`.`cases` TO `ro`@`%`',
      'GRANT SELECT ON `my_db`.`a ``b` TO `ro`@`%` WITH GRANT OPTION',
      'GRANT SELECT, SELECT (`email`, `user`) ON `my_db`.`users` TO `ro`@`%`',
      ...odd,
    ], 'my_db')).toEqual({
      dbLevel: [{ on: '`my\\_db`.*', privs: 'SELECT', grantOption: false }, { on: '`my_db`.*', privs: 'ALL PRIVILEGES', grantOption: true }],
      tables: { cases: { privs: 'SELECT', grantOption: false }, 'a `b': { privs: 'SELECT', grantOption: true }, users: { privs: 'SELECT, SELECT (`email`, `user`)', grantOption: false } },
      other: odd,
    });
  });
});

describe('compare', () => {
  const cls = { tables: ['cases', 'users'], withheld: [{ name: 'user_secrets', why: 'listed' }, { name: 'copy', why: 'column api_key' }] };
  const held = (tables, extra) => ({ dbLevel: [], other: [], tables: Object.fromEntries(Object.entries(tables).map(([t, privs]) => [t, { privs, grantOption: false }])), ...extra });
  const ALL = { cases: 'SELECT', users: 'SELECT' };

  test('settled; a table not granted yet; a grant left by a dropped table is nothing', () => {
    expect(ro.compare(cls, held(ALL), ['cases', 'users'])).toEqual({ missing: [], over: [], byHand: false });
    expect(ro.compare(cls, held({ cases: 'SELECT', old_one: 'SELECT' }))).toEqual({ missing: ['users'], over: [], byHand: false });
  });

  test.each([
    ['the database-wide grant', held(ALL, { dbLevel: [{ on: '`d`.*', privs: 'SELECT', grantOption: false }] }), [], /^the whole database \(SELECT\)$/],
    ['a right to write the whole database', held(ALL, { dbLevel: [{ on: '`d`.*', privs: 'SELECT, INSERT', grantOption: false }] }), [], /^the whole database \(SELECT, INSERT\)$/, true],
    ['a grant on a withheld table', held({ ...ALL, user_secrets: 'SELECT' }), [], /^user_secrets$/],
    ['a grant on a withheld table that is not there now', held({ ...ALL, mcp_tokens: 'SELECT' }), [], /^mcp_tokens$/],
    ['a grant on a look-alike', held({ ...ALL, copy: 'SELECT' }), [], /^copy \(column api_key\)$/],
    ['a column grant', held({ cases: 'SELECT', users: 'SELECT (`email`)' }), [], /^users \(SELECT \(`email`\), not/],
    ['another right on a table', held({ cases: 'SELECT, INSERT', users: 'SELECT' }), [], /^cases \(SELECT, INSERT, not/, true],
    ['a table grant it can pass on', held(ALL, { tables: { cases: { privs: 'SELECT', grantOption: true }, users: { privs: 'SELECT', grantOption: false } } }), [], /^cases \(SELECT WITH GRANT OPTION, not/, true],
    ['a line that is not understood', held(ALL, { other: ['GRANT `r`@`%` TO `ro`@`%`'] }), [], /^1 grant\(s\) not on this database or its tables \(a global right, a role, another database\)$/, true],
    ['a withheld table it can SEE, whatever SHOW GRANTS says', held(ALL), ['cases', 'user_secrets', 'users'], /^user_secrets$/],
  ])('over: %s', (_n, h, visible, want, byHand = false) => {
    const { over, byHand: hand } = ro.compare(cls, h, visible);
    expect(over).toHaveLength(1);
    expect(hand).toBe(byHand);                 // true: the script refuses it, root revokes
    expect(over[0]).toMatch(want);
  });
});

test('accountOf: name@host from CURRENT_USER(), quoted; anything else throws', () => {
  expect(ro.accountOf('yc_ro@%')).toBe("'yc_ro'@'%'");
  expect(ro.accountOf("o'x@10.0.0.%")).toBe("'o''x'@'10.0.0.%'");
  for (const bad of ['', 'nohost', '@%', 'x@', null, 5]) expect(() => ro.accountOf(bad)).toThrow(/not an account name/);
});

test('statements: SELECT on one whole table each, quoted', () => {
  expect(ro.grantStatements(['a`b', 'c'], 'd', RO)).toEqual(["GRANT SELECT ON `d`.`a``b` TO 'ro'@'%'", "GRANT SELECT ON `d`.`c` TO 'ro'@'%'"]);
  expect(ro.grantStatements([], 'd', RO)).toEqual([]);
});

describe('reconcile and reconcileSoon', () => {
  const ENV = { user_ro: 'ro', password_ro: 'x', K_SERVICE: 'svc', ENVIRONMENT: 'production' };
  // a pool whose connections answer what lib/roGrants asks (every statement with a time limit); it records the rest
  const pool = (user, { tables = [], secretColumns = [], views = [], grants = [], onGrant, db = 'd' } = {}) => {
    const p = {
      ran: [], lent: 0, released: 0, destroyed: 0,
      answer: async (sql) => {
        if (/SELECT DATABASE\(\)/.test(sql)) return [[{ db, user }]];
        if (/information_schema\.TABLES/.test(sql)) return [tables.map((name) => ({ name }))];
        if (/information_schema\.COLUMNS/.test(sql)) return [secretColumns];
        if (/information_schema\.VIEWS/.test(sql)) return [views];
        if (sql === 'SHOW GRANTS') return [grants.map((g) => ({ [`Grants for ${user}`]: g }))];
        if (/^GRANT/.test(sql) && onGrant) await onGrant(sql);
        p.ran.push(sql);
        return [{}];
      },
      getConnection: async () => { p.lent += 1; return {
        query: async (o) => { expect(o.timeout).toBeGreaterThan(0); return p.answer(o.sql); },
        release: () => { p.released += 1; }, destroy: () => { p.destroyed += 1; },
      }; },
    };
    return p;
  };
  const on = (...t) => t.map((x) => `GRANT SELECT ON \`d\`.\`${x}\` TO \`ro\`@\`%\``);
  const usage = 'GRANT USAGE ON *.* TO `ro`@`%`';
  const APP = { tables: ['cases', 'late', 'user_secrets', 'users'], secretColumns: [{ name: 'user_secrets', col: 'password_hash' }] };
  const G_LATE = "GRANT SELECT ON `d`.`late` TO 'ro'@'%'";
  let errSpy;
  beforeEach(() => { mockAlert.mockClear(); errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  test('the missing table is granted on a connection of its own: low lock wait, USE, then the GRANT; the connection is not given back', async () => {
    const app = pool('app@%', APP);
    const r = pool('ro@%', { tables: ['cases', 'users'], grants: [usage, ...on('cases', 'users')] });
    await expect(ro.reconcile(app, r, { env: ENV })).resolves.toEqual({ granted: [G_LATE] });
    expect(app.ran).toEqual([`SET SESSION lock_wait_timeout = ${ro.GRANT_LOCK_WAIT_S}`, 'USE `d`', G_LATE]);
    expect([app.lent, app.released, app.destroyed]).toEqual([2, 1, 1]);
    expect([r.ran, r.lent, r.released, r.destroyed]).toEqual([['USE `d`'], 1, 1, 0]);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  test('nothing missing: nothing is issued', async () => {
    const app = pool('app@%', APP);
    await expect(ro.reconcile(app, pool('ro@%', { tables: ['cases', 'late', 'users'], grants: on('cases', 'late', 'users') }), { env: ENV })).resolves.toEqual({ granted: [] });
    expect([app.ran, app.lent, app.released]).toEqual([[], 1, 1]);
  });

  test('a refused GRANT rejects and the connection is still destroyed', async () => {
    const app = pool('app@%', { ...APP, onGrant: async () => { throw Object.assign(new Error('denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' }); } });
    await expect(ro.reconcile(app, pool('ro@%', { tables: ['cases'], grants: on('cases', 'users') }), { env: ENV })).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect(app.destroyed).toBe(1);
  });

  test('a table dropped between the look and its GRANT is passed over: the rest of the batch is granted, no alert', async () => {
    const app = pool('app@%', { ...APP, onGrant: async (sql) => { if (/`cases`/.test(sql)) throw Object.assign(new Error("Table 'd.cases' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 }); } });
    const r = pool('ro@%', { tables: ['users'], grants: on('users') });
    await expect(ro.reconcileSoon(app, r, { env: ENV, now: 1 })).resolves.toEqual({ granted: [G_LATE] });
    expect([app.destroyed, mockAlert.mock.calls.length, errSpy.mock.calls.length]).toEqual([1, 0, 0]);
  });

  test('a read that fails throws its connection away, on either pool: a statement may still be running on it', async () => {
    const broken = (p) => { const ask = p.answer; p.answer = async (sql) => { if (/information_schema\.TABLES/.test(sql)) throw Object.assign(new Error('timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }); return ask(sql); }; return p; };
    const app = broken(pool('app@%', APP));
    await expect(ro.reconcile(app, pool('ro@%'), { env: ENV })).rejects.toThrow('timeout');
    expect([app.lent, app.released, app.destroyed]).toEqual([1, 0, 1]);
    const r = broken(pool('ro@%'));
    await expect(ro.reconcile(pool('app@%', APP), r, { env: ENV })).rejects.toThrow('timeout');
    expect([r.lent, r.released, r.destroyed]).toEqual([1, 0, 1]);
  });

  test('an over-grant throws RO_GRANTS_OVER, names what, grants nothing, and raises no alert of its own', async () => {
    const app = pool('app@%', APP);
    const r = pool('ro@%', { tables: APP.tables, grants: ['GRANT SELECT ON `d`.* TO `ro`@`%`'] });
    await expect(ro.reconcile(app, r, { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', first: true, message: expect.stringMatching(/the whole database \(SELECT\); user_secrets.*No new table is granted until that is put right: run scripts\/roGrantsProvision\.js as root/) });
    await expect(ro.reconcile(app, r, { env: ENV })).rejects.toMatchObject({ first: false });
    expect(app.ran).toEqual([]);
    // what the script refuses is said to be root's to revoke
    await expect(ro.reconcile(app, pool('ro@%', { grants: ['GRANT SELECT, INSERT ON `d`.`cases` TO `ro`@`%`'] }), { env: ENV })).rejects.toThrow(/as root, REVOKE it by hand/);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  test('a look-alike: not granted, one alert per pool on the platform sink — not again at the next look', async () => {
    const app = pool('app@%', { tables: ['cases', 'users_bak'], secretColumns: [{ name: 'users_bak', col: 'password_hash' }] });
    const r = pool('ro@%', { tables: ['cases'], grants: on('cases') });
    await expect(ro.reconcile(app, r, { env: ENV })).resolves.toEqual({ granted: [] });
    await ro.reconcile(app, r, { env: ENV });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert).toHaveBeenCalledWith(mockSink, expect.objectContaining({
      source: 'app', kind: 'ro_grants_withheld', severity: 'error', group_key: 'ro_grants_withheld:users_bak:null',
      context: { table: 'users_bak', why: 'column password_hash', tenant: { id: null } },
    }));
    // another tenant's pool has its own memory
    await ro.reconcile(app, pool('ro@%', { tables: ['cases'], grants: on('cases') }), { env: ENV });
    expect(mockAlert).toHaveBeenCalledTimes(2);
  });

  test('skipped with no read-only account; the same account on both pools, or another database, throws', async () => {
    const app = pool('app@%', APP);
    for (const gone of [['user_ro', 'password_ro'], ['password_ro'], ['user_ro']]) { const env = { ...ENV }; for (const k of gone) delete env[k]; await expect(ro.reconcile(app, app, { env })).resolves.toEqual({ skipped: 'no read-only account configured' }); }
    expect(app.lent).toBe(0);
    await expect(ro.reconcile(app, app, { env: ENV })).rejects.toThrow(/signed in as the app account/);
    await expect(ro.reconcile(app, pool('ro@%', { db: 'elsewhere' }), { env: ENV })).rejects.toThrow(/read-only pool is on database elsewhere, the app on d/);
  });

  test('only on the production service: nothing is asked, and nothing granted, from anywhere else', async () => {
    const app = pool('app@%', APP);
    const r = pool('ro@%', { grants: on('cases') });
    const { K_SERVICE, ...noService } = ENV;
    for (const env of [noService, { ...ENV, K_SERVICE: '' }, { ...ENV, ENVIRONMENT: 'development' }]) {
      await expect(ro.reconcile(app, r, { env })).resolves.toEqual({ skipped: 'not the production service' });
      await expect(ro.reconcileSoon(app, pool('ro@%'), { env, now: 1 })).resolves.toEqual({ skipped: 'not the production service' });
    }
    await expect(ro.reconcile(app, r)).resolves.toEqual({ skipped: 'not the production service' });      // this process's own environment
    expect([app.lent, r.lent]).toEqual([0, 0]);
  });

  test('one look at a time per pool; the next one runs when it has ended, failed or not', async () => {
    let letGo;
    const app = pool('app@%', { ...APP, onGrant: () => new Promise((_, no) => { letGo = no; }) });
    const r = pool('ro@%', { tables: ['cases', 'users'], grants: on('cases', 'users') });
    const first = ro.reconcile(app, r, { env: ENV });
    await expect(ro.reconcile(app, r, { env: ENV })).resolves.toEqual({ skipped: 'a look is running' });
    await expect(ro.reconcileSoon(app, r, { env: ENV, now: 5 })).resolves.toEqual({ skipped: 'a look is running' });
    while (!letGo) await new Promise((x) => setImmediate(x));
    letGo(new Error('gone'));
    await expect(first).rejects.toThrow('gone');
    await expect(ro.reconcileSoon(pool('app@%', APP), r, { env: ENV, now: 6 })).resolves.toEqual({ granted: [G_LATE] });   // the skipped one did not count as a look
  });

  test('soon: at most once a minute per read-only pool, concurrent callers included', async () => {
    const app = pool('app@%', APP);
    const r = pool('ro@%', { tables: ['cases', 'users'], grants: on('cases', 'users') });
    const [a, b] = await Promise.all([ro.reconcileSoon(app, r, { env: ENV, now: 1000 }), ro.reconcileSoon(app, r, { env: ENV, now: 1000 })]);
    expect([a, b]).toEqual([{ granted: [G_LATE] }, { skipped: 'a look is running' }]);
    await expect(ro.reconcileSoon(app, r, { env: ENV, now: 1000 + ro.SOON_MS - 1 })).resolves.toEqual({ skipped: 'looked a moment ago' });
    expect(r.lent).toBe(1);
    await expect(ro.reconcileSoon(app, r, { env: ENV, now: 1000 + ro.SOON_MS })).resolves.toEqual({ granted: [G_LATE] });
    await expect(ro.reconcileSoon(app, pool('ro@%', { tables: ['cases'], grants: on('cases', 'late', 'users') }), { env: ENV, now: 1001 })).resolves.toEqual({ granted: [] });
  });

  test('soon never rejects: an over-grant and a refused GRANT are alerted once each per pool, what passes by itself is logged', async () => {
    const app = pool('app@%', APP);
    const over = pool('ro@%', { tables: ['user_secrets'], grants: on('user_secrets') });
    await expect(ro.reconcileSoon(app, over, { env: ENV, now: 1 })).resolves.toEqual({ failed: 'RO_GRANTS_OVER' });
    await expect(ro.reconcileSoon(app, over, { env: ENV, now: 1 + ro.SOON_MS })).resolves.toEqual({ failed: 'RO_GRANTS_OVER' });
    expect(mockAlert.mock.calls.map(([db, o]) => [db, o.kind, o.severity, o.group_key])).toEqual([[mockSink, 'ro_grants_over', 'error', expect.stringMatching(/^ro_grants_over:[0-9a-f]{12}:null$/)]]);
    // boot met it first (its throw is alerted by startup/init): soon stays quiet
    const met = pool('ro@%', { tables: ['user_secrets'], grants: on('user_secrets') });
    await ro.reconcile(app, met, { env: ENV }).catch(() => {});
    await ro.reconcileSoon(app, met, { env: ENV, now: 1 });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const refusing = pool('app@%', { ...APP, onGrant: async () => { throw Object.assign(new Error('denied'), { code: 'ER_X' }); } });
    const behind = pool('ro@%', { grants: on('cases') });
    for (const now of [1, 1 + ro.SOON_MS]) await expect(ro.reconcileSoon(refusing, behind, { env: ENV, now })).resolves.toEqual({ failed: 'ER_X' });
    expect(mockAlert).toHaveBeenCalledTimes(2);
    expect(mockAlert).toHaveBeenLastCalledWith(mockSink, expect.objectContaining({ kind: 'ro_grants_failed', severity: 'error', message: expect.stringMatching(/^code ER_X\. .*GRANT OPTION/) }));
    // what is not shaped like a code is not repeated: the alert may be about another tenant
    const odd = pool('app@%', { ...APP, onGrant: async () => { throw Object.assign(new Error("denied to 'acct'@'%'"), { code: "denied to 'acct'@'%'" }); } });
    await ro.reconcileSoon(odd, pool('ro@%', { grants: on('cases') }), { env: ENV, now: 1 });
    expect(mockAlert).toHaveBeenCalledTimes(3);
    expect(mockAlert.mock.calls[2][1].context.code).toBe('Error');
    // nor is a grant line, which names accounts and can name another database
    await ro.reconcileSoon(app, pool('ro@%', { grants: ["GRANT SELECT ON `elsewhere`.* TO `acct`@`%`"] }), { env: ENV, now: 1 });
    expect(mockAlert).toHaveBeenCalledTimes(4);
    expect(mockAlert.mock.calls[3][1].kind).toBe('ro_grants_over');
    expect(JSON.stringify(mockAlert.mock.calls.slice(2).map(([, o]) => o))).not.toMatch(/acct|elsewhere/);
    for (const code of ['ER_LOCK_WAIT_TIMEOUT', 'PROTOCOL_SEQUENCE_TIMEOUT', 'ECONNRESET']) {
      const dead = { getConnection: async () => { throw Object.assign(new Error('x'), { code }); } };
      await expect(ro.reconcileSoon(app, dead, { env: ENV, now: 1 })).resolves.toEqual({ failed: code });
    }
    expect(mockAlert).toHaveBeenCalledTimes(4);
    expect(errSpy).toHaveBeenCalledTimes(10);
    for (const bad of [null, undefined, 'pool']) await expect(ro.reconcileSoon(app, bad, { env: ENV })).resolves.toEqual({ skipped: 'no pool' });
  });

  describe('what is alerted again', () => {
    // one read-only pool whose grants, and one app pool whose answer to a GRANT, change between looks a minute apart
    const world = () => {
      const w = { grants: on('cases', 'late', 'users'), refuse: null, now: 1 };
      const app = pool('app@%', { ...APP, onGrant: async () => { if (w.refuse) throw Object.assign(new Error('no'), { code: w.refuse }); } });
      const r = pool('ro@%', { tables: ['cases'] });
      const ask = r.answer;
      r.answer = async (sql) => (sql === 'SHOW GRANTS' ? [w.grants.map((g) => ({ g }))] : ask(sql));
      w.pools = [app, r];
      w.look = async (after = ro.SOON_MS) => { w.now += after; return ro.reconcileSoon(app, r, { env: ENV, now: w.now }); };
      return w;
    };
    const GOOD = on('cases', 'late', 'users');
    const A = [...GOOD, ...on('user_secrets')];
    const B = [...GOOD, ...on('mcp_tokens')];
    const told = () => mockAlert.mock.calls.map(([, o]) => (o.kind === 'ro_grants_over' ? o.context.over.join() : o.context.code));

    test('an over-grant put right that comes back: 2; the same one staying: 1', async () => {
      const w = world();
      w.grants = A; await w.look(); await w.look(); await w.look();
      expect(told()).toEqual(['user_secrets']);
      w.grants = GOOD; await w.look();
      w.grants = A; await w.look(); await w.look();
      expect(told()).toEqual(['user_secrets', 'user_secrets']);
    });

    test('alerted at boot, put right, then another with no restart: alerted', async () => {
      const w = world();
      w.grants = ['GRANT SELECT ON `d`.* TO `ro`@`%`'];
      await expect(ro.reconcile(...w.pools, { env: ENV, now: 1 })).rejects.toMatchObject({ first: true });
      await w.look();
      expect(told()).toEqual([]);
      w.grants = GOOD; await w.look();
      w.grants = A; await w.look();
      expect(told()).toEqual(['user_secrets']);
    });

    test('another over-grant with no good look between: alerted, in a group of its own; the order of the grants is nothing', async () => {
      const w = world();
      w.grants = A; await w.look();
      w.grants = [...A].reverse(); await w.look();
      w.grants = B; await w.look();
      w.grants = [...A, ...on('mcp_tokens')]; await w.look();
      w.grants = [...on('mcp_tokens'), ...A]; await w.look();
      expect(told()).toEqual(['user_secrets', 'mcp_tokens', 'user_secrets,mcp_tokens']);
      expect(new Set(mockAlert.mock.calls.map(([, o]) => o.group_key)).size).toBe(3);
      // the alert's text only counts these; they are told apart all the same
      mockAlert.mockClear();
      for (const db of ['one', 'two']) { w.grants = [`GRANT SELECT ON \`${db}\`.* TO \`ro\`@\`%\``]; await w.look(); }
      expect(mockAlert).toHaveBeenCalledTimes(2);
    });

    // the right, its columns and GRANT OPTION tell two over-grants apart, not the table's name alone
    const S = (privs, go = '') => [...GOOD, `GRANT ${privs} ON \`d\`.\`user_secrets\` TO \`ro\`@\`%\`${go}`];
    const DB = (go = '') => `GRANT SELECT ON \`d\`.* TO \`ro\`@\`%\`${go}`;
    const GO = ' WITH GRANT OPTION';
    test.each([
      ['a column, then the whole table', S('SELECT (`user`)'), S('SELECT'), 'user_secrets (SELECT (`user`))', 'user_secrets'],
      ['SELECT, then rights to write', S('SELECT'), S('SELECT, INSERT, UPDATE'), 'user_secrets', 'user_secrets (SELECT, INSERT, UPDATE)'],
      ['SELECT, then the same to pass on', S('SELECT'), S('SELECT', GO), 'user_secrets', 'user_secrets (SELECT WITH GRANT OPTION)'],
      ['the database, then the same to pass on', [DB()], [DB(GO)], 'the whole database (SELECT)', 'the whole database (SELECT WITH GRANT OPTION)'],
      ['the database, then a write on a withheld table too', [DB()], [DB(), ...S('UPDATE').slice(3)], 'the whole database (SELECT)', 'the whole database (SELECT),user_secrets (UPDATE)'],
    ])('%s: 2 alerts, each once', async (_n, one, two, says1, says2) => {
      const w = world();
      w.grants = one; await w.look(); await w.look();
      w.grants = two; await w.look(); await w.look();
      expect(told()).toEqual([says1, says2]);
      expect(new Set(mockAlert.mock.calls.map(([, o]) => o.group_key)).size).toBe(2);
    });

    test('the identity holds each raw fact by itself, whatever the text says', () => {
      const cls = { tables: ['cases'], withheld: [{ name: 'copy', why: 'column api_key' }] };
      const g = (privs, grantOption = false) => ({ privs, grantOption });
      const db = (on, privs, go) => ({ dbLevel: [{ on, ...g(privs, go) }] });
      const id = (h, over = ['the same text']) => ro.stateOf(cls, { dbLevel: [], other: [], tables: {}, ...h }, over);
      const all = [
        id({}), id({}, ['another text']), id({ other: ['x'] }), id(db('`d`.*', 'SELECT')), id(db('`d`.*', 'SELECT', true)), id(db('`d`.*', 'SELECT, INSERT')), id(db('`\\d`.*', 'SELECT')),
        id({ tables: { user_secrets: g('SELECT') } }), id({ tables: { user_secrets: g('SELECT', true) } }), id({ tables: { user_secrets: g('SELECT (`user`)') } }),
        id({ tables: { copy: g('SELECT') } }), id({ tables: { cases: g('SELECT, INSERT') } }), id({ tables: { cases: g('SELECT', true) } }),
      ];
      expect(new Set(all).size).toBe(all.length);
      for (const s of all) expect(s).toMatch(/^[0-9a-f]{12}$/);
      expect(id({ tables: { cases: g('SELECT') } })).toBe(all[0]);          // what it is meant to hold is no part of it: a new table is no new over-grant
    });

    test('a look-alike says why and with which right', async () => {
      const cls = { tables: [], withheld: [{ name: 'copy', why: 'column api_key' }] };
      expect(ro.compare(cls, { dbLevel: [], other: [], tables: { copy: { privs: 'INSERT', grantOption: true } } }).over).toEqual(['copy (column api_key; INSERT WITH GRANT OPTION)']);
    });

    test('one and then two, back and forth: every change is alerted, at most one a look', async () => {
      const w = world();
      const both = [...A, ...on('mcp_tokens')];
      for (const g of [A, both, both, A, A, both]) { w.grants = g; await w.look(); }
      expect(told()).toEqual(['user_secrets', 'user_secrets,mcp_tokens', 'user_secrets', 'user_secrets,mcp_tokens']);
    });

    test('three days before the script has run, looked at every ten minutes: 3 alerts', async () => {
      const w = world();
      w.grants = [DB()];
      for (let i = 0; i < 72 * 6; i += 1) await w.look(10 * 60 * 1000);
      expect(told()).toHaveLength(3);
    });

    test('the read-only pool on another database, then signed in as the app account: two different failures', async () => {
      const app = pool('app@%', APP);
      let me = { db: 'elsewhere', user: 'ro@%' };
      const r = pool('ro@%');
      const ask = r.answer;
      r.answer = async (sql) => (/SELECT DATABASE/.test(sql) ? [[me]] : ask(sql));
      await ro.reconcileSoon(app, r, { env: ENV, now: 1 });
      me = { db: 'd', user: 'app@%' };
      await ro.reconcileSoon(app, r, { env: ENV, now: 1 + ro.SOON_MS });
      expect(told()).toEqual(['RO_GRANTS_OTHER_DATABASE', 'RO_GRANTS_SAME_ACCOUNT']);
    });

    test('a refused GRANT that passes and comes back: 2; staying: 1; with another code: alerted', async () => {
      const w = world();
      w.grants = on('cases', 'users');
      w.refuse = 'ER_ONE'; await w.look(); await w.look();
      expect(told()).toEqual(['ER_ONE']);
      w.refuse = null; await w.look();
      w.refuse = 'ER_ONE'; await w.look();
      w.refuse = 'ER_TWO'; await w.look();
      expect(told()).toEqual(['ER_ONE', 'ER_ONE', 'ER_TWO']);
    });

    test('a look that finds nothing too much, though its GRANT fails, ends the over-grant', async () => {
      const w = world();
      w.grants = A; await w.look();
      w.grants = on('cases', 'users'); w.refuse = 'ER_ONE'; await w.look();
      w.grants = A; await w.look();
      expect(told()).toEqual(['user_secrets', 'ER_ONE', 'user_secrets']);
    });

    test('one that stays is alerted again after REMIND_MS, not before', async () => {
      const w = world();
      expect(ro.REMIND_MS).toBe(24 * 3600 * 1000);
      w.grants = A; await w.look();
      await w.look(ro.REMIND_MS - 1);
      expect(told()).toHaveLength(1);
      await w.look(ro.SOON_MS);
      expect(told()).toHaveLength(2);
      await w.look();
      expect(told()).toHaveLength(2);
    });
  });

  test('soon holds the request no longer than SOON_WAIT_MS when the database does not answer', async () => {
    jest.useFakeTimers();
    expect(ro.SOON_WAIT_MS).toBeLessThanOrEqual(2000);
    const silent = { getConnection: () => new Promise(() => {}) };
    let out = null;
    ro.reconcileSoon(silent, { ...silent }, { env: ENV, now: 1 }).then((v) => { out = v; });
    await jest.advanceTimersByTimeAsync(ro.SOON_WAIT_MS - 1);
    expect(out).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(out).toEqual({ late: true });
    expect(jest.getTimerCount()).toBe(0);
  });
});
