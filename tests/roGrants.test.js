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
// whose pool it is: a pool here says so itself (`tenant`); production asks lib/tenantDb.js
jest.mock('../lib/tenantDb', () => ({ tenantOf: (h) => (h && h.tenant) || null }));
// which tenant is the environment-wired one: 1 unless a test says otherwise (production asks lib/tenant.js, which
// reads env IMPLICIT_TENANT_ID once at load — 3 since the firm was renumbered)
const mockImplicit = { id: 1 };
jest.mock('../lib/tenant', () => ({ implicit: () => mockImplicit }));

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
  const lines = [
    'GRANT USAGE ON *.* TO `ro`@`%`',
    'GRANT SELECT ON `my\\_db`.* TO `ro`@`%`',
    'GRANT ALL PRIVILEGES ON `my_db`.* TO `ro`@`%` WITH GRANT OPTION',
    'GRANT SELECT ON `my%`.* TO `ro`@`%`',
    'GRANT SELECT ON `my_db`.`cases` TO `ro`@`%`',
    'GRANT SELECT ON `my_db`.`a ``b` TO `ro`@`%` WITH GRANT OPTION',
    'GRANT SELECT, SELECT (`email`, `user`) ON `my_db`.`users` TO `ro`@`%`',
  ];
  const stop = [
    'GRANT SELECT ON *.* TO `ro`@`%`',
    'GRANT USAGE ON *.* TO `ro`@`%` WITH GRANT OPTION',
    'GRANT EXECUTE ON PROCEDURE `my_db`.`p` TO `ro`@`%`',
    'GRANT `r`@`%` TO `ro`@`%`',
    'GRANT SELECT ON `MY_DB`.`cases` TO `ro`@`%`',                    // this database's or not: the server's case rule decides
    'GRANT PROXY ON `a`@`%` TO `ro`@`%` WITH GRANT OPTION',
    'GRANT PROXY ON a@% TO ro@%',
    'something else',
    // a line is read only when the whole of it is what SHOW GRANTS writes
    'GRANT SELECT ON ``.* TO `ro`@`%`',                                // a database with no name
    'GRANT SELECT ON ``.`t` TO `ro`@`%`',
    'GRANT EXECUTE ON PROCEDURE ``.`p` TO `ro`@`%`',
    'GRANT SELECT ON "other"."t" TO "ro"@"%"',                         // names quoted another way (ANSI_QUOTES)
    'GRANT SELECT ON "other".* TO "ro"@"%"',
    'GRANT "r"@"%" TO "ro"@"%"',
    "GRANT 'r'@'%' TO `ro`@`%`",
    'GRANT select ON `other`.* TO `ro`@`%`',                           // not a privilege word
    'GRANT SELECT (id) ON `other`.`t` TO `ro`@`%`',                    // a column that is not quoted
    'GRANT SELECT ON `other`.* TO `ro`@`%` WITH MORE',
    'GRANT SELECT ON `other`.* TO `ro`@`%`, `b`@`%`',
    'GRANT SELECT ON `other`.* TO ro',
  ];
  const imposed = [
    ['elsewhere', 'GRANT SELECT ON `other`.* TO `ro`@`%`'],
    ['elsewhere', 'GRANT ALL PRIVILEGES ON `other`.* TO `ro`@`%` WITH GRANT OPTION'],
    ['elsewhere', 'GRANT SELECT ON `other`.`my_db` TO `ro`@`%`'],
    ['elsewhere', 'GRANT SELECT (`id`) ON `other`.`t` TO `ro`@`%` WITH GRANT OPTION'],
    ['elsewhere', 'GRANT EXECUTE ON PROCEDURE `other`.`p` TO `ro`@`%`'],
    ['elsewhere', 'GRANT EXECUTE, ALTER ROUTINE ON FUNCTION `other`.`f` TO `ro`@`%` WITH GRANT OPTION'],
    ['proxy', 'GRANT PROXY ON `a`@`%` TO `ro`@`%`'],
    ['proxy', 'GRANT PROXY ON ``@`` TO `ro`@`%`'],
  ];
  const TABLES = { cases: { privs: 'SELECT', grantOption: false }, 'a `b': { privs: 'SELECT', grantOption: true }, users: { privs: 'SELECT, SELECT (`email`, `user`)', grantOption: false } };
  const db = (on, privs, grantOption, reach) => ({ on, privs, grantOption, reach });
  const all = [...lines, ...stop, ...imposed.map(([, l]) => l)];

  test.each([
    ['as written (partial_revokes = 1)', true, ['inert', 'exact', 'inert']],
    ['as a pattern (partial_revokes = 0)', false, ['exact', 'wide', 'wide']],
    ['not said: both readings are taken, nothing that may reach the database is left out', undefined, ['unknown', 'unknown', 'unknown']],
  ])('database-wide, table, column and GRANT OPTION; what is imposed; what stops — the name read %s', (_n, literal, reach) => {
    expect(ro.parseGrants(all, 'my_db', literal)).toEqual({
      dbLevel: [db('`my\\_db`.*', 'SELECT', false, reach[0]), db('`my_db`.*', 'ALL PRIVILEGES', true, reach[1]), db('`my%`.*', 'SELECT', false, reach[2])],
      tables: TABLES,
      other: stop,
      imposed: imposed.map(([kind, line]) => ({ kind, line })),
    });
  });

  // tenant 1's database: neither `_` nor `%` in its name
  test('a name with no _ or %: the same under either setting, and with none said', () => {
    const plain = ['GRANT SELECT ON `lawdb`.* TO `ro`@`%`', 'GRANT SELECT ON `lawdb`.`cases` TO `ro`@`%`', 'GRANT SELECT ON `lawd_`.* TO `ro`@`%`', 'GRANT SELECT ON `law\\db`.* TO `ro`@`%`'];
    const want = (third, fourth) => ({
      dbLevel: [db('`lawdb`.*', 'SELECT', false, 'exact'), ...(third ? [db('`lawd_`.*', 'SELECT', false, third)] : []), ...(fourth ? [db('`law\\db`.*', 'SELECT', false, fourth)] : [])],
      tables: { cases: { privs: 'SELECT', grantOption: false } }, other: [],
      imposed: [...(third ? [] : [{ kind: 'elsewhere', line: plain[2] }]), ...(fourth ? [] : [{ kind: 'elsewhere', line: plain[3] }])],
    });
    // the grant on the database itself reads 'exact' each time; a neighbour's pattern is told for what it is under each
    expect(ro.parseGrants(plain, 'lawdb', true)).toEqual(want('inert', 'inert'));
    expect(ro.parseGrants(plain, 'lawdb', false)).toEqual(want('wide', 'exact'));          // `\d` is `d` to the pattern reader: this database, written another way
    expect(ro.parseGrants(plain, 'lawdb')).toEqual(want('unknown', 'unknown'));
    for (const literal of [true, false, undefined, null]) {
      expect(ro.parseGrants(plain.slice(0, 2), 'lawdb', literal)).toEqual({ dbLevel: [db('`lawdb`.*', 'SELECT', false, 'exact')], tables: { cases: { privs: 'SELECT', grantOption: false } }, other: [], imposed: [] });
    }
  });

  // A name can hold any text. Inside a quoted name nothing is a part of the line: a role, or a column, whose name
  // reads like the rest of a grant on another database is still the role, the column.
  describe('a name that reads like a piece of a grant line', () => {
    const TAIL = ' ON ``.`` TO y';
    const quoted = (name) => `\`${name.replace(/`/g, '``')}\``;
    const ROLE = `GRANT \`r\`@\`%\`,${quoted(`x${TAIL}`)}@\`%\` TO \`ro\`@\`%\``;
    const COLUMN = `GRANT INSERT (${quoted(`c)${TAIL}`)}) ON \`my_db\`.\`cases\` TO \`ro\`@\`%\``;
    const COLUMN_SELECT = `GRANT SELECT (${quoted('c) ON `other`.`t` TO `ro`@`%')}), INSERT (\`id\`) ON \`my_db\`.\`cases\` TO \`ro\`@\`%\``;

    test.each([['as written', true], ['as a pattern', false], ['not said', null]])('a role line is a stop, whatever a role on it is called — the name read %s', (_n, literal) => {
      expect(ro.parseGrants([ROLE], 'my_db', literal)).toEqual({ dbLevel: [], tables: {}, other: [ROLE], imposed: [] });
    });

    test.each([['as written', true], ['as a pattern', false], ['not said', null]])('a column list on a table of this database is that table\'s grant, whatever a column is called: an over-grant — the name read %s', (_n, literal) => {
      for (const line of [COLUMN, COLUMN_SELECT]) {
        const held = ro.parseGrants([line], 'my_db', literal);
        expect([held.imposed, held.other, Object.keys(held.tables)]).toEqual([[], [], ['cases']]);
        expect(held.tables.cases.privs).toMatch(/INSERT/);
        const c = ro.compare({ tables: ['cases'], withheld: [] }, held, ['cases']);
        expect([c.over.length, c.byHand, c.imposed]).toEqual([1, true, { proxy: 0, elsewhere: 0 }]);
        expect(c.over[0]).toMatch(/^cases \(.*not SELECT on the whole table alone\)$/);
      }
    });

    test('a long line of pieces that almost fit is read in no time', () => {
      const lines = [
        `GRANT ${'A '.repeat(20000)}`,
        `GRANT ${'A, '.repeat(20000)}`,
        `GRANT ${'A ON '.repeat(20000)}`,
        `GRANT SELECT (${'`a`, '.repeat(20000)}`,
        `GRANT SELECT (\`${'``'.repeat(30000)}`,
        `GRANT ${'SELECT (`a`), '.repeat(10000)}ON \`o\`.\`t\` TO \`ro\`@\`%\`x`,
        `GRANT SELECT ON \`${'``'.repeat(30000)}`,
        `GRANT SELECT ON \`o\`.\`t\` TO \`${'``'.repeat(30000)}`,
      ];
      const t0 = Date.now();
      const held = ro.parseGrants(lines, 'my_db', false);
      expect(Date.now() - t0).toBeLessThan(500);
      expect([held.other.length, held.imposed.length]).toEqual([lines.length, 0]);
    });
  });

  // The server compares a pattern with a name byte by byte: a letter outside ASCII is two bytes or more.
  test.each([['as written', true], ['as a pattern', false], ['not said', null]])('a name with a letter outside ASCII is matched as the server matches it, over its bytes — the name read %s', (_n, literal) => {
    const want = (lit, pat) => (literal === true ? lit : literal === false ? pat : (lit || pat) && 'unknown');
    // `é` is two bytes, `€` three
    expect(ro.reachOf('caf__', 'café', literal)).toBe(want('inert', 'wide'));
    expect(ro.reachOf('caf_', 'café', literal)).toBe(want(null, null));
    expect(ro.reachOf('caf___', 'caf€', literal)).toBe(want('inert', 'wide'));
    expect(ro.reachOf('caf__', 'caf€', literal)).toBe(want(null, null));
    expect(ro.reachOf('c_fé', 'café', literal)).toBe(want('inert', 'wide'));
    expect(ro.reachOf('café', 'café', literal)).toBe('exact');
    expect(ro.reachOf('caf\\é', 'café', literal)).toBe(want('inert', 'exact'));
    expect(ro.reachOf('CAFé', 'café', literal)).toBe('unknown');
    const line = 'GRANT SELECT ON `caf__`.* TO `ro`@`%`';
    const held = ro.parseGrants([line], 'café', literal);
    expect([held.imposed, held.other, held.dbLevel.map((d) => [d.on, d.reach])]).toEqual([[], [], [['`caf__`.*', want('inert', 'wide')]]]);
    // the other letter case of a letter outside ASCII: this database's or not is the server's to say — a stop
    expect(ro.parseGrants(['GRANT SELECT ON `CAFÉ`.* TO `ro`@`%`'], 'café', literal)).toMatchObject({ imposed: [], other: ['GRANT SELECT ON `CAFÉ`.* TO `ro`@`%`'] });
  });

  test('reachOf: what a database-wide grant under a name is to a database, under each setting', () => {
    const rows = [
      // name,        database, as written, as a pattern, not said
      ['p_q',         'p_q',    'exact',    'wide',       'unknown'],
      ['p\\_q',       'p_q',    'inert',    'exact',      'unknown'],
      ['p%',          'p_q',    'inert',    'wide',       'unknown'],
      ['%',           'p_q',    'inert',    'wide',       'unknown'],
      ['p_q',         'pxq',    'inert',    'wide',       'unknown'],
      ['p\\_q',       'pxq',    null,       null,         null],
      ['pxq',         'p_q',    null,       null,         null],
      ['P_Q',         'p_q',    'unknown',  'wide',       'unknown'],
      ['P\\_Q',       'p_q',    'inert',    'unknown',    'unknown'],
      ['plain',       'plain',  'exact',    'exact',      'exact'],
      ['PLAIN',       'plain',  'unknown',  'unknown',    'unknown'],
      ['plain',       'plainer', null,      null,         null],
      ['a\\b',        'a\\b',   'exact',    'inert',      'unknown'],
      ['50\\%',       '50%',    'inert',    'exact',      'unknown'],
    ];
    for (const [name, d, lit, pat, none] of rows) expect([name, d, ro.reachOf(name, d, true), ro.reachOf(name, d, false), ro.reachOf(name, d, null)]).toEqual([name, d, lit, pat, none]);
  });

  test('a name of many wildcards is compared in no time: the text is another account\'s to choose', () => {
    const t0 = Date.now();
    for (let i = 0; i < 200; i += 1) expect(ro.reachOf(`${'%a'.repeat(31)}%b`, 'a'.repeat(64), false)).toBeNull();
    expect(ro.reachOf(`${'%a'.repeat(31)}%`, 'a'.repeat(64), false)).toBe('wide');
    expect(Date.now() - t0).toBeLessThan(500);
  });

  test('exactScope: the name that is this database alone, for the setting; none on a guess', () => {
    expect([ro.exactScope('p_q%r', true), ro.exactScope('p_q%r', false)]).toEqual(['`p_q%r`.*', '`p\\_q\\%r`.*']);
    expect([ro.exactScope('lawdb', true), ro.exactScope('lawdb', false)]).toEqual(['`lawdb`.*', '`lawdb`.*']);
    for (const name of ['p_q%r', 'lawdb', 'a`b', 'a\\b']) for (const literal of [true, false]) expect([name, literal, ro.reachOf(ro.exactScope(name, literal).slice(1, -3).replace(/``/g, '`'), name, literal)]).toEqual([name, literal, 'exact']);
    for (const bad of [undefined, null, 1, 'ON']) expect(() => ro.exactScope('p_q', bad)).toThrow(/is not known/);
  });

  test('heldBy asks the server how it reads a name, on the connection it reads the grants from', async () => {
    const conn = (v, sent = []) => ({ sent, query: async (sql) => { sent.push(sql); return sql === 'SELECT @@partial_revokes AS v' ? [v] : [[{ g: 'GRANT SELECT ON `p\\_q`.* TO `ro`@`%`' }]]; } });
    for (const [v, literal, reach] of [[[{ v: 1 }], true, 'inert'], [[{ v: '1' }], true, 'inert'], [[{ v: 0 }], false, 'exact'], [[{ v: '0' }], false, 'exact'], [[], null, 'unknown'], [[{ v: 2 }], null, 'unknown'], [[{ v: null }], null, 'unknown']]) {
      const c = conn(v);
      const held = await ro.heldBy(c, 'p_q');
      expect([held.literal, held.dbLevel.map((d) => d.reach)]).toEqual([literal, [reach]]);
      expect(c.sent).toEqual(['SELECT @@partial_revokes AS v', 'SHOW GRANTS']);
    }
    const c = conn([{ v: 1 }]);
    await ro.heldBy(c, 'p_q', "'a'@'%'");
    expect(c.sent[1]).toBe("SHOW GRANTS FOR 'a'@'%'");
  });
});

describe('compare', () => {
  const cls = { tables: ['cases', 'users'], withheld: [{ name: 'user_secrets', why: 'listed' }, { name: 'copy', why: 'column api_key' }] };
  const NONE = { proxy: 0, elsewhere: 0 };
  const held = (tables, extra) => ({ dbLevel: [], other: [], imposed: [], tables: Object.fromEntries(Object.entries(tables).map(([t, privs]) => [t, { privs, grantOption: false }])), ...extra });
  const ALL = { cases: 'SELECT', users: 'SELECT' };

  test('settled; a table not granted yet; a grant left by a dropped table is nothing', () => {
    expect(ro.compare(cls, held(ALL), ['cases', 'users'])).toEqual({ missing: [], over: [], byHand: false, imposed: NONE });
    expect(ro.compare(cls, held({ cases: 'SELECT', old_one: 'SELECT' }))).toEqual({ missing: ['users'], over: [], byHand: false, imposed: NONE });
  });

  test('imposed lines are counted by kind and are no over-grant', () => {
    const lines = [{ kind: 'elsewhere', line: 'x' }, { kind: 'proxy', line: 'y' }, { kind: 'elsewhere', line: 'z' }];
    expect(ro.compare(cls, held({ cases: 'SELECT' }, { imposed: lines }))).toEqual({ missing: ['users'], over: [], byHand: false, imposed: { proxy: 1, elsewhere: 2 } });
    // a held picture from before the kind existed
    expect(ro.compare(cls, { dbLevel: [], other: [], tables: {} }).imposed).toEqual(NONE);
  });

  test.each([
    ['the database-wide grant', held(ALL, { dbLevel: [{ on: '`d`.*', privs: 'SELECT', grantOption: false, reach: 'exact' }] }), [], /^the whole database \(SELECT\)$/],
    ['one under a name that is a pattern', held(ALL, { dbLevel: [{ on: '`d_`.*', privs: 'SELECT', grantOption: false, reach: 'wide' }] }), [], /^the whole database, under a name the server reads as a pattern that may cover others \(SELECT\)$/],
    ['one written for the other setting', held(ALL, { dbLevel: [{ on: '`\\d`.*', privs: 'SELECT', grantOption: false, reach: 'inert' }] }), [], /^the whole database under a name the server does not read as this one \(it reaches nothing now, and would with the other setting\) \(SELECT\)$/],
    ['one on a server that did not say how it reads names', held(ALL, { dbLevel: [{ on: '`d_`.*', privs: 'SELECT', grantOption: false, reach: 'unknown' }] }), [], /^the whole database, if the server reads its name that way \(it did not say how\) \(SELECT\)$/],
    ['one with no reach given', held(ALL, { dbLevel: [{ on: '`d`.*', privs: 'SELECT', grantOption: false }] }), [], /^the whole database, if the server reads its name that way/],
    ['a right to write the whole database', held(ALL, { dbLevel: [{ on: '`d`.*', privs: 'SELECT, INSERT', grantOption: false, reach: 'exact' }] }), [], /^the whole database \(SELECT, INSERT\)$/, true],
    ['a grant on a withheld table', held({ ...ALL, user_secrets: 'SELECT' }), [], /^user_secrets$/],
    ['a grant on a withheld table that is not there now', held({ ...ALL, mcp_tokens: 'SELECT' }), [], /^mcp_tokens$/],
    ['a grant on a look-alike', held({ ...ALL, copy: 'SELECT' }), [], /^copy \(column api_key\)$/],
    ['a column grant', held({ cases: 'SELECT', users: 'SELECT (`email`)' }), [], /^users \(SELECT \(`email`\), not/],
    ['another right on a table', held({ cases: 'SELECT, INSERT', users: 'SELECT' }), [], /^cases \(SELECT, INSERT, not/, true],
    ['a table grant it can pass on', held(ALL, { tables: { cases: { privs: 'SELECT', grantOption: true }, users: { privs: 'SELECT', grantOption: false } } }), [], /^cases \(SELECT WITH GRANT OPTION, not/, true],
    ['a line that is not understood', held(ALL, { other: ['GRANT `r`@`%` TO `ro`@`%`'] }), [], /^1 grant\(s\) not on this database's tables \(a global right, a role, a routine, a line that is not understood\)$/, true],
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
  const pool = (user, { tables = [], secretColumns = [], views = [], grants = [], onGrant, db = 'd', partialRevokes = 1, tenant } = {}) => {
    const p = {
      ran: [], lent: 0, released: 0, destroyed: 0, limits: new Set(), ...(tenant ? { tenant } : {}),
      answer: async (sql) => {
        if (/SELECT DATABASE\(\)/.test(sql)) return [[{ db, user }]];
        if (sql === 'SELECT @@partial_revokes AS v') return [[{ v: partialRevokes }]];
        if (/information_schema\.TABLES/.test(sql)) return [tables.map((name) => ({ name }))];
        if (/information_schema\.COLUMNS/.test(sql)) return [secretColumns];
        if (/information_schema\.VIEWS/.test(sql)) return [views];
        if (sql === 'SHOW GRANTS') return [grants.map((g) => ({ [`Grants for ${user}`]: g }))];
        if (/^GRANT/.test(sql) && onGrant) await onGrant(sql);
        p.ran.push(sql);
        return [{}];
      },
      getConnection: async () => { p.lent += 1; return {
        query: async (o) => { expect(o.timeout).toBeGreaterThan(0); p.limits.add(o.timeout); return p.answer(o.sql); },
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
    await expect(ro.reconcile(app, pool('ro@%'), { env: ENV, retryAfterMs: null })).rejects.toThrow('timeout');
    expect([app.lent, app.released, app.destroyed]).toEqual([1, 0, 1]);
    const r = broken(pool('ro@%'));
    await expect(ro.reconcile(pool('app@%', APP), r, { env: ENV, retryAfterMs: null })).rejects.toThrow('timeout');
    expect([r.lent, r.released, r.destroyed]).toEqual([1, 0, 1]);
  });

  describe('at boot the look has more time, and one more try', () => {
    const TIMEOUT = () => Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });
    // a pool whose first `fails` reads of the table list do not answer in time
    const slow = (p, fails, err = TIMEOUT) => { let n = 0; const ask = p.answer; p.answer = async (sql) => { if (/information_schema\.TABLES/.test(sql) && (n += 1) <= fails) throw err(); return ask(sql); }; return p; };
    const RO_OK = () => pool('ro@%', { tables: ['cases', 'users'], grants: on('cases', 'users') });

    test('the limits: 20 s a read at boot, 5 s before a query; a GRANT has its own either way', async () => {
      expect([ro.BOOT_READ_MS, ro.READ_MS, ro.BOOT_RETRY_MS]).toEqual([20000, 5000, 3000]);
      const app = pool('app@%', APP); const r = RO_OK();
      await ro.reconcile(app, r, { env: ENV });
      expect([[...r.limits], [...app.limits]]).toEqual([[20000], [20000, 5000]]);          // the app pool: its reads, then the GRANT's connection
      const app2 = pool('app@%', APP); const r2 = RO_OK();
      await ro.reconcileSoon(app2, r2, { env: ENV, now: 1 });
      expect([[...r2.limits], [...app2.limits]]).toEqual([[5000], [5000]]);
      // a caller of reconcileSoon cannot lengthen them
      const app3 = pool('app@%', APP); const r3 = RO_OK();
      await ro.reconcileSoon(app3, r3, { env: ENV, now: 1, readMs: 60000, retryAfterMs: 1 });
      expect([[...r3.limits], [...app3.limits]]).toEqual([[5000], [5000]]);
    });

    test.each([['the app pool', true], ['the read-only pool', false]])('a read on %s that times out once: looked at again after the pause, granted, nothing thrown and nothing alerted', async (_n, onApp) => {
      jest.useFakeTimers();
      const app = onApp ? slow(pool('app@%', APP), 1) : pool('app@%', APP);
      const r = onApp ? RO_OK() : slow(RO_OK(), 1);
      let out = null;
      ro.reconcile(app, r, { env: ENV }).then((v) => { out = v; }, (e) => { out = e; });
      await jest.advanceTimersByTimeAsync(ro.BOOT_RETRY_MS - 1);
      expect(out).toBeNull();                                        // it is waiting, not looking again at once
      await expect(ro.reconcile(app, r, { env: ENV })).resolves.toEqual({ skipped: 'a look is running' });
      await jest.advanceTimersByTimeAsync(1);
      expect(out).toEqual({ granted: [G_LATE] });
      const bad = onApp ? app : r;
      expect([bad.lent - (onApp ? 1 : 0), bad.destroyed - (onApp ? 1 : 0), bad.released]).toEqual([2, 1, 1]);     // the app pool lent one more, for the GRANT
      expect([mockAlert.mock.calls.length, errSpy.mock.calls.length, jest.getTimerCount()]).toEqual([0, 0, 0]);
    });

    test('it times out twice: thrown, as a failure that passes by itself (no `first`), after exactly two looks', async () => {
      const app = slow(pool('app@%', APP), 2);
      const err = await ro.reconcile(app, RO_OK(), { env: ENV, retryAfterMs: 0 }).then(() => null, (e) => e);
      expect([err.code, 'first' in err, app.lent]).toEqual(['PROTOCOL_SEQUENCE_TIMEOUT', false, 2]);
      await expect(ro.reconcile(app, RO_OK(), { env: ENV, retryAfterMs: 0 })).resolves.toEqual({ granted: [G_LATE] });
    });

    test('what does not pass by itself is not tried again: an over-grant, a refused GRANT, a misconfigured pool', async () => {
      const app = pool('app@%', APP);
      const over = pool('ro@%', { tables: APP.tables, grants: ['GRANT SELECT ON `d`.* TO `ro`@`%`'] });
      await expect(ro.reconcile(app, over, { env: ENV, retryAfterMs: 0 })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER' });
      expect(over.lent).toBe(1);
      const refusing = pool('app@%', { ...APP, onGrant: async () => { throw Object.assign(new Error('denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' }); } });
      await expect(ro.reconcile(refusing, RO_OK(), { env: ENV, retryAfterMs: 0 })).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
      expect(refusing.lent).toBe(2);                                 // its reads, and the GRANT's connection: once each
      const elsewhere = pool('ro@%', { db: 'elsewhere' });
      await expect(ro.reconcile(app, elsewhere, { env: ENV, retryAfterMs: 0 })).rejects.toMatchObject({ code: 'RO_GRANTS_OTHER_DATABASE' });
      expect(elsewhere.lent).toBe(1);
    });

    test('before a query nothing is tried twice: one timeout is the answer, logged, and the request is let go', async () => {
      const app = slow(pool('app@%', APP), 1);
      await expect(ro.reconcileSoon(app, RO_OK(), { env: ENV, now: 1 })).resolves.toEqual({ failed: 'PROTOCOL_SEQUENCE_TIMEOUT' });
      expect([app.lent, mockAlert.mock.calls.length]).toEqual([1, 0]);
    });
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

  describe('whether a tenant has upkeep is decided on its own pools', () => {
    const NO_CRED = [['user_ro', 'password_ro'], ['password_ro'], ['user_ro']].map((gone) => { const env = { ...ENV }; for (const k of gone) delete env[k]; return env; });
    const RO_OK = (more) => pool('ro@%', { tables: ['cases', 'users'], grants: on('cases', 'users'), ...more });

    afterEach(() => { mockImplicit.id = 1; });

    // H1: the id was a constant 1 in lib/roGrants.js and stayed 1 when the wired tenant became 3.
    test('the WIRED tenant is asked for, not written: wired as tenant 3, tenant 3 is skipped while the credential is unset and tenant 1 is kept up', async () => {
      mockImplicit.id = 3;
      for (const env of NO_CRED) {
        const app = pool('app@%', APP);
        const wired = RO_OK({ tenant: { id: 3 } });
        await expect(ro.reconcile(app, wired, { env })).resolves.toEqual({ skipped: 'no read-only account configured' });
        await expect(ro.reconcileSoon(app, RO_OK({ tenant: { id: 3 } }), { env, now: 1 })).resolves.toEqual({ skipped: 'no read-only account configured' });
        expect([app.lent, wired.lent]).toEqual([0, 0]);
        // tenant 1 is the platform tenant there: its credential is the registry's, and its pool is kept up
        await expect(ro.reconcile(pool('app@%', APP), RO_OK({ tenant: { id: 1 } }), { env })).resolves.toEqual({ granted: [G_LATE] });
        await expect(ro.reconcileSoon(pool('app@%', APP), RO_OK({ tenant: { id: 1 } }), { env, now: 1 })).resolves.toEqual({ granted: [G_LATE] });
      }
      // a pool of no known tenant is nobody's environment
      await expect(ro.reconcile(pool('app@%', APP), RO_OK({}), { env: NO_CRED[0] })).resolves.toEqual({ granted: [G_LATE] });
      // with the credential set the wired tenant is kept up like any other
      await expect(ro.reconcile(pool('app@%', APP), RO_OK({ tenant: { id: 3 } }), { env: ENV })).resolves.toEqual({ granted: [G_LATE] });
    });

    test('no tenant id is written in lib/roGrants.js: it asks lib/tenant.js implicit()', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'roGrants.js'), 'utf8');
      expect(src).toContain("return tenantIdOf(pool) === require('./tenant').implicit().id;");
      expect(src).not.toMatch(/TENANT_ID\s*=\s*\d/);
    });

    test('tenant 1, whose credential is the environment\'s: skipped while it is unset, nothing asked', async () => {
      const app = pool('app@%', APP);
      const r = RO_OK({ tenant: { id: 1 } });
      for (const env of NO_CRED) {
        await expect(ro.reconcile(app, r, { env })).resolves.toEqual({ skipped: 'no read-only account configured' });
        await expect(ro.reconcileSoon(app, RO_OK({ tenant: { id: 1 } }), { env, now: 1 })).resolves.toEqual({ skipped: 'no read-only account configured' });
      }
      expect([app.lent, r.lent]).toEqual([0, 0]);
      await expect(ro.reconcile(app, r, { env: ENV })).resolves.toEqual({ granted: [G_LATE] });
    });

    test('any other tenant: tenant 1\'s environment is not asked — its pool is there, so it is kept up', async () => {
      for (const env of NO_CRED) {
        for (const tenant of [{ id: 2 }, { id: 7 }, undefined]) {
          const app = pool('app@%', APP);
          await expect(ro.reconcile(app, RO_OK({ tenant }), { env })).resolves.toEqual({ granted: [G_LATE] });
          await expect(ro.reconcileSoon(pool('app@%', APP), RO_OK({ tenant }), { env, now: 1 })).resolves.toEqual({ granted: [G_LATE] });
        }
      }
    });

    test('the app\'s own pool handed as the read-only one is never skipped: it throws, marked to be alerted — for any tenant, whatever the environment', async () => {
      for (const tenant of [undefined, { id: 1 }, { id: 2 }]) {
        const app = pool('app@%', { ...APP, tenant });
        const err = await ro.reconcile(app, app, { env: ENV }).catch((e) => e);
        expect([err.code, err.first, app.ran.filter((q) => /^GRANT/.test(q))]).toEqual(['RO_GRANTS_SAME_ACCOUNT', true, []]);
        expect(err.message).toMatch(/signed in as the app account/);
      }
      // through the query's look: the alert is raised, by its code
      const app = pool('app@%', APP);
      await expect(ro.reconcileSoon(app, app, { env: ENV, now: 1 })).resolves.toEqual({ failed: 'RO_GRANTS_SAME_ACCOUNT' });
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context.code])).toEqual([['ro_grants_failed', 'RO_GRANTS_SAME_ACCOUNT']]);
    });

    test('what is no pool at all: reconcile rejects before anything is asked (the caller alerts a boot step that throws); before a query it is skipped', async () => {
      const app = pool('app@%', APP);
      for (const none of [null, undefined, 'pool', 5]) {
        await expect(ro.reconcile(app, none, { env: ENV })).rejects.toThrow(TypeError);
        await expect(ro.reconcileSoon(app, none, { env: ENV, now: 1 })).resolves.toEqual({ skipped: 'no pool' });
      }
      expect(app.lent).toBe(0);
    });

    test('two pools on one account, or on two databases, throw', async () => {
      const app = pool('app@%', APP);
      await expect(ro.reconcile(app, pool('app@%', APP), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_SAME_ACCOUNT', message: expect.stringMatching(/signed in as the app account/) });
      await expect(ro.reconcile(app, pool('ro@%', { db: 'elsewhere' }), { env: ENV })).rejects.toThrow(/read-only pool is on database elsewhere, the app on d/);
    });

    test('whose pool it is cannot be asked: it is kept up, not skipped', async () => {
      const r = RO_OK();
      Object.defineProperty(r, 'tenant', { get() { throw new Error('no registry'); } });
      await expect(ro.reconcile(pool('app@%', APP), r, { env: NO_CRED[0] })).resolves.toEqual({ granted: [G_LATE] });
    });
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
    await ro.reconcileSoon(app, pool('ro@%', { grants: ['GRANT `elsewhere`@`%` TO `acct`@`%`'] }), { env: ENV, now: 1 });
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
      for (const role of ['one', 'two']) { w.grants = [`GRANT \`${role}\`@\`%\` TO \`ro\`@\`%\``]; await w.look(); }
      expect(mockAlert).toHaveBeenCalledTimes(2);
      expect(mockAlert.mock.calls.map(([, o]) => o.kind)).toEqual(['ro_grants_over', 'ro_grants_over']);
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

  describe('a line put on the account from outside this database is told, and stops nothing', () => {
    const ELSE = (db = 'otherdb', acct = 'zq_owner') => `GRANT SELECT ON \`${db}\`.* TO \`${acct}\`@\`%\``;
    const PROXY = (who = 'zq_owner') => `GRANT PROXY ON \`${who}\`@\`%\` TO \`ro\`@\`%\``;
    const world = (grants) => {
      const w = { grants, now: 1 };
      const app = pool('app@%', APP);
      const r = pool('ro@%', { tables: ['cases'] });
      const ask = r.answer;
      r.answer = async (sql) => (sql === 'SHOW GRANTS' ? [w.grants.map((g) => ({ g }))] : ask(sql));
      w.app = app; w.r = r;
      w.look = async (after = ro.SOON_MS) => { w.now += after; return ro.reconcileSoon(app, r, { env: ENV, now: w.now }); };
      return w;
    };
    const BASE = on('cases', 'users');
    const kinds = () => mockAlert.mock.calls.map(([, o]) => o.kind);

    test('a right on another database and a proxy line: the new table is granted all the same; one alert of its own kind — counts, no account and no database named', async () => {
      const w = world([...BASE, ELSE(), ELSE('otherdb2'), PROXY()]);
      await expect(w.look()).resolves.toEqual({ granted: [G_LATE], imposed: { proxy: 1, elsewhere: 2 } });
      expect(w.app.ran).toContain(G_LATE);
      expect(mockAlert).toHaveBeenCalledTimes(1);
      const [sink, o] = mockAlert.mock.calls[0];
      expect([sink, o.source, o.kind, o.severity, o.context]).toEqual([mockSink, 'app', 'ro_grants_imposed', 'error', { imposed: { proxy: 1, elsewhere: 2 }, tenant: { id: null } }]);
      expect(o.group_key).toBe('ro_grants_imposed:null');
      expect(o.message).toMatch(/^3 grant line\(s\) .*: 2 on another database, 1 proxy\. They do not stop its upkeep\./);
      expect(JSON.stringify(o)).not.toMatch(/zq_|otherdb|`ro`/);
      expect(errSpy).not.toHaveBeenCalled();
    });

    test('at boot too: reconcile resolves, with the counts, and raises that alert itself', async () => {
      const app = pool('app@%', APP);
      const r = pool('ro@%', { tables: ['cases'], grants: [...BASE, PROXY()], tenant: { id: 4 } });
      await expect(ro.reconcile(app, r, { env: ENV })).resolves.toEqual({ granted: [G_LATE], imposed: { proxy: 1, elsewhere: 0 } });
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context, o.group_key])).toEqual([['ro_grants_imposed', { imposed: { proxy: 1, elsewhere: 0 }, tenant: { id: 4 } }, 'ro_grants_imposed:4']]);
    });

    test('with none, the result is what it was: no `imposed` in it', async () => {
      const w = world(BASE);
      expect(Object.keys(await w.look())).toEqual(['granted']);
    });

    test('the same lines staying: one alert, again after REMIND_MS and not before; in any order they are the same', async () => {
      const w = world([...BASE, ELSE(), PROXY()]);
      await w.look(); await w.look();
      w.grants = [PROXY(), ...BASE, ELSE()]; await w.look();
      await w.look(ro.REMIND_MS - 3 * ro.SOON_MS - 1);
      expect(kinds()).toEqual(['ro_grants_imposed']);
      await w.look(ro.SOON_MS + 1);
      expect(kinds()).toEqual(['ro_grants_imposed', 'ro_grants_imposed']);
      expect(new Set(mockAlert.mock.calls.map(([, o]) => o.group_key)).size).toBe(1);
    });

    test('every change is alerted once, all in the tenant\'s ONE group — another line, another account behind the same count, gone and back', async () => {
      const w = world([...BASE, ELSE()]);
      await w.look();
      w.grants = [...BASE, ELSE(), PROXY()]; await w.look(); await w.look();
      w.grants = [...BASE, ELSE('otherdb', 'zq_second'), PROXY()]; await w.look();      // the text of the alert is the same; it is told apart
      w.grants = [...BASE, ELSE('otherdb3'), PROXY()]; await w.look();
      expect(kinds()).toHaveLength(4);
      expect(mockAlert.mock.calls.slice(1).map(([, o]) => o.message.slice(0, 60))).toEqual(Array(3).fill(mockAlert.mock.calls[1][1].message.slice(0, 60)));
      w.grants = BASE; await w.look();
      w.grants = [...BASE, ELSE('otherdb3'), PROXY()]; await w.look(); await w.look();
      expect(kinds()).toHaveLength(5);
      // lines that change at every look open no group of their own: the digest and its cooldown go by the group
      expect(new Set(mockAlert.mock.calls.map(([, o]) => o.group_key))).toEqual(new Set(['ro_grants_imposed:null']));
      expect(JSON.stringify(mockAlert.mock.calls.map(([, o]) => o))).not.toMatch(/zq_|otherdb/);
    });

    test('beside an over-grant: each is alerted for itself; the over-grant still stops everything, and a change of the one is no change of the other', async () => {
      const w = world([...BASE, ELSE(), ...on('user_secrets')]);
      await expect(w.look()).resolves.toEqual({ failed: 'RO_GRANTS_OVER' });
      expect(w.app.ran).toEqual([]);
      expect(kinds()).toEqual(['ro_grants_imposed', 'ro_grants_over']);
      expect(mockAlert.mock.calls[1][1].context.over).toEqual(['user_secrets']);
      w.grants = [...BASE, ELSE(), PROXY(), ...on('user_secrets')]; await w.look();        // the imposed lines changed: that alert alone
      expect(kinds()).toEqual(['ro_grants_imposed', 'ro_grants_over', 'ro_grants_imposed']);
      w.grants = [...BASE, ELSE(), PROXY(), ...on('mcp_tokens')]; await w.look();          // the over-grant changed: that alert alone
      expect(kinds()).toEqual(['ro_grants_imposed', 'ro_grants_over', 'ro_grants_imposed', 'ro_grants_over']);
    });

    test.each([
      ['a global right', 'GRANT SELECT ON *.* TO `ro`@`%`'],
      ['a role', 'GRANT `r`@`%` TO `ro`@`%`'],
      ['a routine of this database', 'GRANT EXECUTE ON PROCEDURE `d`.`p` TO `ro`@`%`'],
      ['a proxy line it can pass on', 'GRANT PROXY ON `zq_owner`@`%` TO `ro`@`%` WITH GRANT OPTION'],
      ['a right on the whole database', 'GRANT SELECT ON `d`.* TO `ro`@`%`'],
      ['GRANT OPTION on the whole database', 'GRANT USAGE ON `d`.* TO `ro`@`%` WITH GRANT OPTION'],
      ['a right to write a table', 'GRANT SELECT, INSERT ON `d`.`cases` TO `ro`@`%`'],
      ['a withheld table', 'GRANT SELECT ON `d`.`user_secrets` TO `ro`@`%`'],
      ['a line that is not understood', 'GRANT SOMETHING NEW'],
      ['a role line with a role whose name reads like a grant on another database', 'GRANT `r`@`%`,`x ON ``.`` TO y`@`%` TO `ro`@`%`'],
      ['a column list on its table with a column whose name reads like one', 'GRANT INSERT (`c) ON ``.`` TO y`) ON `d`.`cases` TO `ro`@`%`'],
      ['a database with no name', 'GRANT SELECT ON ``.* TO `ro`@`%`'],
      ['names quoted another way', 'GRANT SELECT ON "otherdb"."t" TO "ro"@"%"'],
    ])('still a stop: %s', async (_n, line) => {
      for (const partialRevokes of [1, 0, null]) {
        mockAlert.mockClear();
        const app = pool('app@%', APP);
        const r = pool('ro@%', { tables: ['cases'], grants: [...BASE, line], partialRevokes });
        await expect(ro.reconcileSoon(app, r, { env: ENV, now: 1 })).resolves.toEqual({ failed: 'RO_GRANTS_OVER' });
        expect([app.ran, kinds()]).toEqual([[], ['ro_grants_over']]);
      }
    });

    // the database's own name, read as the server reads it (the pool's partial_revokes)
    test.each([
      ['a pattern that covers this database, on a server that reads patterns', 'GRANT SELECT ON `d%`.* TO `ro`@`%`', 0, 'stop'],
      ['the same text on a server that reads names as written: another database\'s', 'GRANT SELECT ON `zz%`.* TO `ro`@`%`', 1, 'imposed'],
      ['a pattern that does not cover it', 'GRANT SELECT ON `e%`.* TO `ro`@`%`', 0, 'imposed'],
      ['a name that would cover it under the other setting', 'GRANT SELECT ON `d%`.* TO `ro`@`%`', 1, 'stop'],
    ])('%s', async (_n, line, partialRevokes, want) => {
      const app = pool('app@%', APP);
      const r = pool('ro@%', { tables: ['cases'], grants: [...BASE, line], partialRevokes });
      const out = await ro.reconcileSoon(app, r, { env: ENV, now: 1 });
      expect(out).toEqual(want === 'stop' ? { failed: 'RO_GRANTS_OVER' } : { granted: [G_LATE], imposed: { proxy: 0, elsewhere: 1 } });
      expect(kinds()).toEqual([want === 'stop' ? 'ro_grants_over' : 'ro_grants_imposed']);
    });
  });

  describe('seenBy', () => {
    const conn = (sent = []) => ({ sent, query: async (sql, values) => { sent.push([sql, values]); return /^SELECT DATABASE/.test(sql) ? [[{ db: 'here', user: 'u@%' }]] : /^SELECT CURRENT_USER/.test(sql) ? [[{ user: 'u@%' }]] : /TABLES/.test(sql) ? [[{ name: 't' }]] : [[]]; } });
    const READS = [
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      "SELECT TABLE_NAME AS name, COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND (LOWER(COLUMN_NAME) IN (?) OR LOWER(COLUMN_NAME) LIKE '%value%') ORDER BY TABLE_NAME, ORDINAL_POSITION",
      'SELECT TABLE_NAME AS name, VIEW_DEFINITION AS def FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    ];

    test('with no database named: the connection\'s own, asked for in the same words as ever', async () => {
      for (const args of [[], [undefined]]) {
        const c = conn();
        await expect(ro.seenBy(c, ...args)).resolves.toEqual({ db: 'here', user: 'u@%', tables: ['t'], secretColumns: {}, settingsLike: {}, views: {} });
        expect(c.sent.map(([sql]) => sql)).toEqual(['SELECT DATABASE() AS db, CURRENT_USER() AS user', ...READS]);
        expect(c.sent.slice(1).map(([, v]) => v[0])).toEqual(['here', 'here', 'here']);
      }
    });

    test('with one named: that one is listed, the connection is not asked where it is, and the name is only ever a bound value', async () => {
      const name = "o'ther`; DROP -- %_";
      const c = conn();
      await expect(ro.seenBy(c, name)).resolves.toEqual({ db: name, user: 'u@%', tables: ['t'], secretColumns: {}, settingsLike: {}, views: {} });
      expect(c.sent.map(([sql]) => sql)).toEqual(['SELECT CURRENT_USER() AS user', ...READS]);
      expect(c.sent.slice(1).map(([, v]) => v[0])).toEqual([name, name, name]);
      expect(c.sent.map(([sql]) => sql).join('\n')).not.toContain('DROP');
    });

    test('a name that is not one is refused before anything is asked', async () => {
      for (const bad of ['', null, 5, ['d'], { d: 1 }]) {
        const c = conn();
        await expect(ro.seenBy(c, bad)).rejects.toThrow('roGrants: the database to list is not a name');
        expect(c.sent).toEqual([]);
      }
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

describe('a routine line is read as strictly as a table line', () => {
  test.each([
    ['privilege words not in capitals', 'GRANT execute ON PROCEDURE `other`.`p` TO `ro`@`%`'],
    ['two accounts after TO', 'GRANT EXECUTE ON PROCEDURE `other`.`p` TO `x`@`%` TO `ro`@`%`'],
  ])('%s is a stop, never another database\'s line', (_n, line) => {
    for (const literal of [true, false, null]) {
      const got = ro.parseGrants([line], 'd', literal);
      expect(got.imposed).toEqual([]);
      expect(got.other).toEqual([line]);
    }
  });

  test('a name ending in a lone backslash is its own exact name', () => {
    expect(ro.reachOf('a\\', 'a\\', false)).toBe('exact');
  });
});
