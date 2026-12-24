// tests/usersCredentialColumnsDrop.test.js
//
/**
 * scripts/usersCredentialColumnsDrop.js without a database: run() over a
 * scripted connection (what the real engine cannot be made to answer, and the
 * paths CI must see), the live-code check over stand-ins and over a real git
 * repository made for the test, the stored-definition list against
 * ref/database.sql, and the record. The real-engine run is
 * tests/usersCredentialColumnsDrop.mysql.test.js (gated).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const S = require('../scripts/usersCredentialColumnsDrop');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const LIVE_OK = async () => ({ ok: true, detail: 'stand-in' });

const plain = (name, type, over = {}) => ({ COLUMN_NAME: name, COLUMN_TYPE: type, IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: '', CHARACTER_SET_NAME: null, COLLATION_NAME: null, COLUMN_COMMENT: '', ...over });
const USERS = () => [plain('user', 'tinyint'), ...S.COLUMNS.map((c) => ({ COLUMN_NAME: c, ...S.EXPECT[c] })),
  plain('password_version', 'int unsigned', { COLUMN_DEFAULT: '0', COLUMN_COMMENT: S.VERSION_OLD }), plain('roles', 'varchar(9)')];

/** A stand-in that behaves like the database for the statements the script sends. */
function db(over = {}) {
  const st = { cols: USERS(), people: 9, missing: 0, refs: {}, defHits: {}, idx: true, grants: 0, mine: ['GRANT ALL PRIVILEGES ON `yc`.* TO `app`@`%`'], tables: [], ...over };
  const calls = []; const txn = [];
  return {
    st, calls, txn,
    async beginTransaction() { txn.push('begin'); }, async rollback() { txn.push('rollback'); }, async commit() { txn.push('commit'); },
    async query({ sql }, params) {
      calls.push(sql);
      if (st.on) st.on(sql, st);
      const key = Object.keys(S.SQL).find((k) => S.SQL[k] === sql);
      if (key === 'who') return [[{ cu: 'app@%', db: 'yc', v: '8.4' }]];
      if (key === 'columns') return [params[0] === 'users' ? st.cols : ['user', ...S.COLUMNS].map((c) => ({ COLUMN_NAME: c }))];
      if (key === 'people') return [[{ n: st.people, missing: String(st.missing) }]];
      if (key === 'defCols') return [[...S.DEFS, ...st.tables].map(([t, c]) => ({ t, c }))];
      if (key === 'mine') return [st.mine.map((g) => ({ 'Grants for app@%': g }))];
      if (key === 'keys') return [[...new Set(S.DEFS.map(([t]) => t))].flatMap((t) => (t === 'shared_values' ? ['ns', 'k'] : ['id']).map((c) => ({ t, c })))];
      if (key === 'lockWait') return [{}];
      if (key === 'drop') { if (!st.dropFails) { st.cols = st.cols.filter((c) => !S.COLUMNS.includes(c.COLUMN_NAME)); st.idx = !!st.idxStays; } return [{}]; }
      if (key === 'comment') { if (!st.commentFails) st.cols = st.cols.map((c) => (c.COLUMN_NAME === 'password_version' ? { ...c, COLUMN_COMMENT: S.VERSION_NEW } : c)); return [{}]; }
      if (key === 'smokeRow') return [[{ user: 0, ...(st.starKeeps ? { reset_token: null } : {}) }]];
      if (key === 'smokeRead') return [[{ n: st.people, held: st.people - (st.unread || 0) }]];
      if (key === 'smokeUpd') return [{ affectedRows: st.matched === undefined ? 1 : st.matched }];
      if (key === 'grants') { if (st.grants instanceof Error) throw st.grants; return [[{ n: st.grants }]]; }
      if (key === 'indexes') return [[{ name: 'PRIMARY', body: 'user' }, ...(st.idx ? [{ name: S.INDEX, body: 'reset_token' }] : []), ...(st.refs.indexes || [])]];
      if (key) return [st.refs[key] || []];
      const loose = S.DEFS.find(([t, c]) => S.defLooseSql(t, c) === sql);
      if (loose) return [[{ n: String((st.looseHits || {})[loose.join('.')] || 0) }]];
      const def = S.DEFS.find(([t, c]) => S.defCountSql(t, c) === sql);
      if (!def) throw new Error('unscripted SQL: ' + sql);
      expect(params).toEqual([S.DEF_PATTERN]);
      return [[{ n: String(st.defHits[def.join('.')] || 0) }]];
    },
  };
}
const go = async (c, opts = {}) => { const log = []; const r = await S.run(c, { live: LIVE_OK, log: (l) => log.push(l), ...opts }); return { ...r, log: log.join('\n') }; };
const alters = (c) => c.calls.filter((s) => /^ALTER/.test(s));

describe('run()', () => {
  test('CHECK writes nothing; --apply re-reads under the short lock wait, drops, corrects the comment, verifies, and rolls its smoke back', async () => {
    const a = db();
    expect([(await go(a)).state, alters(a), a.calls.includes(S.SQL.lockWait), a.txn]).toEqual(['check', [], false, []]);
    const c = db();
    const r = await go(c, { apply: true });
    expect([r.ok, r.state, alters(c), c.txn]).toEqual([true, 'applied-now', [S.SQL.drop, S.SQL.comment], ['begin', 'rollback']]);
    const [lw, drop] = [c.calls.indexOf(S.SQL.lockWait), c.calls.indexOf(S.SQL.drop)];
    expect(c.calls.slice(lw, drop).filter((s) => s === S.SQL.people)).toHaveLength(1);
    expect(r.line).toBe('APPLIED — GO. The three columns are gone from users: no build from before the code that stopped naming the columns can serve. Next: any commit regenerates ref/database.sql (pre-commit hook).');
  });

  test('it does not start without a live-code check', async () => {
    await expect(S.run(db(), { log: () => {} })).rejects.toThrow('a live-build check is required');
  });

  test.each(['views', 'routines', 'events'])('%s this account cannot read → NO-GO', async (kind) => {
    for (const body of [null, '', '  ']) {
      const c = db({ refs: { [kind]: [{ name: 'hidden', body }] } });
      expect([body, (await go(c, { apply: true })).state, alters(c)]).toEqual([body, 'blocked', []]);
    }
  });

  test('every stored definition counts: one row anywhere → NO-GO that names it', async () => {
    for (const [t, c] of S.DEFS) {
      const d = db({ defHits: { [`${t}.${c}`]: 2 } });
      const r = await go(d, { apply: true });
      expect([t, c, r.state, alters(d), r.log.includes(`stored definition ${t}.${c} (2 row(s)`)]).toEqual([t, c, 'blocked', [], true]);
    }
  });

  test('a stored definition found: the query that finds its rows, by key and never the text, and the two ways forward', async () => {
    const r = await go(db({ defHits: { 'shared_values.v': 1, 'credentials.config': 3 } }));
    const x = (c) => `LOWER(CAST(\`${c}\` AS CHAR))`;
    const where = (c) => `WHERE (${S.COLUMNS.map((n) => `${x(c)} LIKE '%${n}%'`).join(' OR ')}) AND ${x(c)} REGEXP '${S.DEF_PATTERN}';`;
    expect(r.log).toContain(`    SELECT \`ns\`, \`k\` FROM \`shared_values\` ${where('v')}\n`);
    expect(r.log).toContain(`    SELECT \`id\` FROM \`credentials\` ${where('config')}\n`);
    expect(r.log).toMatch(/two ways forward for each, once a person has read EVERY row listed:\n.*edit the definition;\n.*history row nobody should edit \(any \*_versions table, casey_card_steps, casey_notes\) → a reviewed commit that takes the entry out of DEFS in this script\.\n.*removes the WHOLE column from the sweep, not one row/);
    expect(S.findSql('t', 'c', [])).toMatch(/^SELECT COUNT\(\*\) FROM `t` WHERE/);
    expect((await go(db())).log).not.toMatch(/ways forward/);
  });

  test('a text MySQL cannot match the pattern on: the plain look alone decides, and says so; the query to find it is that one', async () => {
    for (const code of ['ER_REGEXP_TIME_OUT', 'ER_REGEXP_STACK_OVERFLOW']) {
      const on = (sql) => { if (sql === S.defCountSql('pages', 'html')) throw Object.assign(new Error('t'), { code }); };
      expect([code, (await go(db({ on }))).state]).toEqual([code, 'check']);
      const r = await go(db({ on, looseHits: { 'pages.html': 1 } }), { apply: true });
      expect([code, r.state]).toEqual([code, 'blocked']);
      expect(r.log).toMatch(/stored definition pages\.html \(1 row\(s\); too long for MySQL/);
      expect(r.log).toContain(`    ${S.findSql('pages', 'html', ['id'], true)}\n`);
      expect(S.findSql('pages', 'html', ['id'], true)).not.toMatch(/REGEXP/);
    }
  });

  test('any other failure in the sweep names the table and column', async () => {
    const on = (sql) => { if (sql === S.defCountSql('pages', 'html')) throw Object.assign(new Error('t'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }); };
    expect((await go(db({ on }))).line).toMatch(/^NO-GO — reading the state: the stored definitions in pages\.html failed \(PROTOCOL_SEQUENCE_TIMEOUT: t\)\. The columns are NOT dropped\./);
    const live = async () => { throw new Error('x'); };
    expect((await go(db(), { live })).line).toMatch(/^NO-GO — the live-code check failed/);
  });

  test('a problem found on a rerun, the columns gone: the last line says they are', async () => {
    const gone = () => ({ cols: USERS().filter((c) => !S.COLUMNS.includes(c.COLUMN_NAME)), idx: false });
    expect((await go(db({ ...gone(), missing: 1 }))).line).toMatch(/^NO-GO — 1 problem\(s\) above\. The columns are already dropped\. Nothing was changed by this run\. Once/);
    expect((await go(db({ missing: 1 }))).line).toMatch(/above\. Nothing was changed\. Once/);
    const on = (sql) => { if (sql === S.SQL.people) throw new Error('t'); };
    expect((await go(db({ ...gone(), on }))).line).toMatch(/^NO-GO — the columns ARE dropped; reading the state failed/);      // known by then
  });

  test('a definition written between the two looks: its rows are listed too', async () => {
    const r = await go(db({ on: (sql, st) => { if (sql === S.SQL.lockWait) st.defHits = { 'pages.html': 1 }; } }), { apply: true });
    expect([r.state, /SELECT `id` FROM `pages` WHERE/.test(r.log)]).toEqual(['changed', true]);
  });

  test('a connection lost while idle does not end the process', () => {
    const raw = Object.assign(new (require('events'))(), { promise() { return { raw: this }; } });
    let config;
    const c = S.openConnection({ createConnection: (o) => { config = o; return raw; } }, { host: 'h', database: 'd' });
    expect(c.raw).toBe(raw);
    expect(config).toEqual({ host: 'h', database: 'd', timezone: 'Z', connectTimeout: 15000 });
    expect(() => raw.emit('error', new Error('PROTOCOL_CONNECTION_LOST'))).not.toThrow();
    const src = read('scripts/usersCredentialColumnsDrop.js');
    expect(src.match(/createConnection\(/g)).toHaveLength(1);                   // the CLI opens it this way and no other
    expect(src).toContain('conn = openConnection(mysql, ');
  });

  test('a table whose own column has one of the names (cta_links, user_secrets) is not a hit', async () => {
    const tables = [['cta_links', 'password_hash'], ['user_secrets', 'password_hash'], ['user_secrets', 'reset_token']];
    expect((await go(db({ tables }))).state).toBe('check');
    expect(S.DEFS.filter(([, c]) => S.NAMES_RE.test(c))).toEqual([]);
  });

  test('an account that does not show it may see every object → NO-GO, CHECK and --apply alike', async () => {
    for (const apply of [false, true]) {
      const c = db({ mine: ['GRANT USAGE ON *.* TO `app`@`%`', 'GRANT SELECT, SHOW VIEW, EXECUTE, EVENT ON `yc`.* TO `app`@`%`'] });
      const r = await go(c, { apply });
      expect([r.state, alters(c)]).toEqual(['blocked', []]);
      expect(r.log).toMatch(/app@% does not show TRIGGER on this schema/);
    }
  });

  test('lacking(): what SHOW GRANTS has to show, on this whole schema', () => {
    const on = (what, where = '`yc_x`.*') => S.lacking([`GRANT ${what} ON ${where} TO \`a\`@\`%\` WITH GRANT OPTION`], 'yc_x');
    const all = 'SELECT, INSERT, SHOW VIEW, EVENT, TRIGGER';
    for (const where of ['*.*', '`yc_x`.*', '`yc\\_x`.*']) {
      expect([where, on('ALL PRIVILEGES', where)]).toEqual([where, []]);
      for (const r of ['EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE', 'SHOW_ROUTINE']) expect([where, r, on(`${all}, ${r}`, where)]).toEqual([where, r, []]);
    }
    const list = 'one of EXECUTE / CREATE ROUTINE / ALTER ROUTINE / SHOW_ROUTINE';
    expect(on(all)).toEqual([list]);
    for (const p of ['SELECT', 'SHOW VIEW', 'EVENT', 'TRIGGER']) expect([p, on(`${all}, EXECUTE`.split(', ').filter((x) => x !== p).join(', '))]).toEqual([p, [p]]);
    const none = ['SELECT', 'SHOW VIEW', 'TRIGGER', 'EVENT', list];
    for (const where of ['`other`.*', '`yc_x`.`users`', '`ycax`.*']) expect([where, on('ALL PRIVILEGES', where)]).toEqual([where, none]);
    // one of the grants that fit is used, whichever: never their sum; what *.* gives counts with either
    const two = ['GRANT ALL PRIVILEGES ON `yc_x`.* TO `a`@`%`', `GRANT SELECT, SHOW VIEW, EVENT, EXECUTE ON \`yc\\_x\`.* TO \`a\`@\`%\``];
    for (const g of [two, [...two].reverse()]) expect(S.lacking(g, 'yc_x')).toEqual([expect.stringMatching(/^one plain grant \(.*uses one of the grants that fit/)]);
    for (const p of ['yc%', 'yc\\_%', 'y__x', '%', 'yc\\__']) expect([p, S.lacking([`GRANT ALL PRIVILEGES ON \`${p}\`.* TO \`a\`@\`%\``], 'yc_x')]).toEqual([p, [expect.stringMatching(/a pattern is not judged/)]]);
    expect(S.lacking(['GRANT ALL PRIVILEGES ON `a_b\\_c`.* TO `a`@`%`'], 'a_b_c')).toEqual([expect.stringMatching(/a pattern is not judged/)]);
    for (const p of ['yd%', 'yc\\%', 'c_x', 'yc_x2', 'yc.x']) expect([p, S.lacking([`GRANT ALL PRIVILEGES ON \`${p}\`.* TO \`a\`@\`%\``], 'yc_x')]).toEqual([p, none]);
    expect(S.lacking(['GRANT ALL PRIVILEGES ON `yc\\_x`.* TO `a`@`%`'], 'ycax')).toEqual(none);
    expect(S.lacking([...two, 'GRANT ALL PRIVILEGES ON *.* TO `a`@`%`'], 'yc_x')).toEqual([]);
    expect(S.lacking([`GRANT ${all} ON *.* TO \`a\`@\`%\``, 'GRANT EXECUTE ON `yc_x`.* TO `a`@`%`'], 'yc_x')).toEqual([]);
    expect(S.lacking(['GRANT `boss`@`%` TO `a`@`%`'], 'yc_x')).toEqual(none);                    // through a role: not shown, so not counted
    expect(S.lacking(['GRANT ALL PRIVILEGES ON *.* TO `a`@`%`', 'REVOKE TRIGGER ON `yc_x`.* FROM `a`@`%`'], 'yc_x')).toEqual(['TRIGGER (revoked on `yc_x`.*)']);
  });

  test('users together with a * in a body', () => {
    for (const yes of ['INSERT INTO t SELECT * FROM users', 'SELECT u.* FROM `users` u', 'select COUNT(*), u.* from yc.USERS u', 'INSERT INTO t TABLE users', 'table  `yc` . `users` LIMIT 1', 'TABLE yc.users', 'SELECT a FROM t NATURAL LEFT JOIN users']) expect([yes, S.usersStar(yes)]).toEqual([yes, true]);
    for (const no of ['SELECT COUNT( * ) FROM users', 'SELECT * FROM user_secrets', 'SELECT * FROM users_old', 'SELECT user FROM users', 'TABLE users_old', 'SELECT user FROM users; DROP TABLE users_old', 'SELECT user FROM users -- a table of users', 'SELECT a FROM t NATURAL JOIN user_secrets']) expect([no, S.usersStar(no)]).toEqual([no, false]);
  });

  test.each(['triggers', 'routines', 'events'])('%s with such a body → NO-GO; a view is spelled out by the server', async (kind) => {
    const body = 'INSERT INTO t SELECT * FROM users';
    expect((await go(db({ refs: { [kind]: [{ name: 'x', body }] } }))).log).toMatch(/x — it names users together with a \*/);
    expect((await go(db({ refs: { views: [{ name: 'x', body }] } }))).state).toBe('check');
  });

  test('nobody in users → NO-GO: not the expected database', async () => {
    expect((await go(db({ people: 0 }), { apply: true })).state).toBe('blocked');
  });

  test.each([
    ['the columns still there', { dropFails: true }, /still there: password_hash, reset_token, reset_expires/],
    ['the index still there', { idxStays: true }, /the index idx_reset_token is still there/],
    ['the comment not landed', { commentFails: true }, /the comment on password_version did not land/],
    ['another column changed', { on: (sql, st) => { if (sql === S.SQL.drop) st.cols = st.cols.map((c) => (c.COLUMN_NAME === 'roles' ? { ...c, COLUMN_DEFAULT: 'x' } : c)); } }, /do not read back exactly/],
    ['the order changed', { on: (sql, st) => { if (sql === S.SQL.drop) st.cols = st.cols.slice().reverse(); } }, /do not read back exactly/],
    ['a row gone', { on: (sql, st) => { if (sql === S.SQL.drop) st.people = 8; } }, /row count went from 9 to 8/],
    ['SELECT * still carrying one', { starKeeps: true }, /SELECT \* still returns reset_token/],
    ['the sign-in read missing someone', { unread: 1 }, /the sign-in read finds 8 of 9 people/],
    ['a one-row UPDATE matching none', { matched: 0 }, /matched 0 rows/],
  ])('an end state that does not verify (%s) → NO-GO', async (_n, over, says) => {
    const r = await go(db(over), { apply: true });
    expect([r.ok, r.state]).toEqual([false, 'verify-failed']);
    expect(r.log).toMatch(says);
    expect(r.line).toContain(S.RECORD);
    expect(r.line).toContain(over.dropFails ? 'it ran but the columns are still there' : 'the columns ARE dropped');
  });

  test('the grants query: a refusal is said; any other failure is not taken for one', async () => {
    const e = (code) => Object.assign(new Error(code), { code });
    expect((await go(db({ grants: e('ER_TABLEACCESS_DENIED_ERROR') }), { apply: true })).line).toMatch(/GO\. .* Then, as root/);
    expect((await go(db({ grants: e('PROTOCOL_CONNECTION_LOST') }), { apply: true })).line).toMatch(/^NO-GO — the columns ARE dropped; counting the column grants failed \(PROTOCOL_CONNECTION_LOST/);
  });

  test('the grants query names its database, and shows it; the report account keeps the password Cloud Run holds', async () => {
    const r = await go(db({ grants: 2 }), { apply: true });
    expect(r.log).toContain("SELECT Db, User, Host, Column_name FROM mysql.columns_priv WHERE Db = 'yc' AND Table_name = 'users' AND Column_name IN ('password_hash', 'reset_token', 'reset_expires');");
    expect(r.log).toMatch(/no row: nothing to do, and the report account needs nothing\. A row for yc_report: .*--apply --rotate\n.*REPORT_DB_PASSWORD must be the password Cloud Run ALREADY holds: .* loses its login/);
  });

  const lost = () => Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
  const said = (code) => Object.assign(new Error('no'), { code, sqlState: 'HY000' });
  const failAt = (key, e, nth = 1) => { let n = 0; return { on: (sql) => { if (sql === S.SQL[key] && ++n === nth) throw e; } }; };
  const AGAIN = 'node scripts/usersCredentialColumnsDrop.js';
  test.each([
    ['the first read', failAt('who', lost()), 'stopped', `NO-GO — reading the state failed (PROTOCOL_CONNECTION_LOST: gone). Whether the columns are dropped is not known. Nothing was changed by this run. Next: ${AGAIN}`],
    ['the second look', failAt('lockWait', lost()), 'stopped', `NO-GO — the second look, on the session that writes failed (PROTOCOL_CONNECTION_LOST: gone). The columns are NOT dropped. Nothing was changed by this run. Next: ${AGAIN}`],
    ['the DROP, refused', failAt('drop', said('ER_LOCK_WAIT_TIMEOUT')), 'stopped', `NO-GO — the DROP failed (ER_LOCK_WAIT_TIMEOUT: no). The columns are NOT dropped. Nothing was changed by this run. Next: ${AGAIN}`],
    ['the DROP, no answer', failAt('drop', lost()), 'stopped-unknown', `NO-GO — the DROP failed (PROTOCOL_CONNECTION_LOST: gone) with no answer from the server: the columns may or may not be dropped. Next: ${AGAIN} says which.`],
    ['the DROP, the server going away', failAt('drop', said('ER_SERVER_SHUTDOWN')), 'stopped-unknown', /may or may not be dropped/],
    ['the comment', failAt('comment', said('ER_X')), 'stopped-dropped', `NO-GO — the columns ARE dropped; the comment on users.password_version failed (ER_X: no). Rerun to finish: ${AGAIN} --apply`],
    ['the look after', failAt('who', lost(), 3), 'stopped-dropped', /^NO-GO — the columns ARE dropped; verifying failed .* Rerun to finish: .* --apply$/],
    ['the smoke', failAt('smokeRow', lost()), 'stopped-dropped', /^NO-GO — the columns ARE dropped; verifying failed \(/],
    ['a rerun that finds them dropped', { cols: USERS().filter((c) => !S.COLUMNS.includes(c.COLUMN_NAME)), idx: false, ...failAt('comment', lost()) }, 'stopped-dropped', /the columns ARE dropped/],
  ])('a failure at %s says what stands', async (_n, over, state, line) => {
    const r = await go(db(over), { apply: true });
    expect([r.ok, r.state]).toEqual([false, state]);
    if (typeof line === 'string') expect(r.line).toBe(line); else expect(r.line).toMatch(line);
  });

  test('a live check that throws is a NO-GO too', async () => {
    expect((await go(db(), { apply: true, live: async () => { throw new Error('x'); } })).line).toMatch(/^NO-GO — the live-code check failed \(x\)\. The columns are NOT dropped/);
  });

  test('the CHECK line says there is no way back, naming the commit; with the columns already gone it does not', async () => {
    expect((await go(db(), { live: async () => ({ ok: true, detail: 'x', code: 'aaaaaaa' }) })).line)
      .toBe(`CHECK OK — GO. Next: ${AGAIN} --apply — after it no build from before aaaaaaa can serve (48a35d0 included), and there is no way back`);
    const gone = db({ cols: USERS().filter((c) => !S.COLUMNS.includes(c.COLUMN_NAME)), idx: false });
    expect((await go(gone)).line).toBe(`CHECK OK — GO. Next: ${AGAIN} --apply — the columns are already dropped; it writes the comment`);
  });

  test('every NO-GO line in the script names the next command', () => {
    const lines = read('scripts/usersCredentialColumnsDrop.js').split('\n').filter((l) => /`[^`]*NO-GO —/.test(l) && !/^\s*(\*|\/\/)/.test(l));
    expect(lines).toHaveLength(7);
    expect(lines.filter((l) => !/\$\{CMD\}/.test(l))).toEqual([]);
  });

  test('no statement reads a credential: the names appear in counts, NULL tests and the DROP only', () => {
    const naming = Object.entries(S.SQL).filter(([, sql]) => S.NAMES_RE.test(sql)).map(([k]) => k).sort();
    expect(naming).toEqual(['drop', 'fks', 'grants', 'comment', 'smokeRead'].sort());
    expect(S.SQL.smokeRead).toMatch(/SELECT COUNT\(\*\) AS n, COUNT\(s\.user\) AS held FROM/);
    expect(S.SQL.smokeRow).toMatch(/SELECT \* FROM `users`/);      // its row's keys are looked at, never printed: the twin reads the log
  });
});

describe('the live-code check', () => {
  const MINE = 'a'.repeat(40), LIVE = 'b'.repeat(40);
  const NOW = read(S.HELPER);
  const res = (body, status = 200) => async () => ({ ok: status === 200, status, json: async () => body });
  const git = (over = {}) => ({ codeCommit: () => MINE, isAncestor: (a, b) => a === MINE && b === LIVE, fileAt: (c, f) => (c === LIVE && f === S.HELPER ? NOW : null), head: () => 'd'.repeat(40), ...over });
  const base = { url: 'https://app.example/api/version', git: git(), fetchImpl: res({ commit: LIVE }) };

  test('the live build contains the code and its helper writes only the version → ok', async () => {
    expect(await S.liveCheck(base)).toEqual({ ok: true, code: 'aaaaaaa', detail: 'https://app.example/api/version says bbbbbbb: it contains aaaaaaa, and its lib/userSecrets.js writes only password_version to users [this checkout: HEAD ddddddd]' });
  });

  test('it asks production by name, whatever the environment says; the CLI gives it no other', async () => {
    const was = process.env.APP_URL;
    process.env.APP_URL = 'http://localhost:3000';
    let asked;
    try { await S.liveCheck({ git: git(), fetchImpl: async (u) => { asked = u; return res({ commit: LIVE })(); } }); } finally { if (was === undefined) delete process.env.APP_URL; else process.env.APP_URL = was; }
    expect(asked).toBe('https://app.4lsg.com/api/version');
    const src = read('scripts/usersCredentialColumnsDrop.js');
    expect(src).toContain('live: () => liveCheck({ root }) }');
    expect(src).not.toMatch(/APP_URL/);
  });

  test.each([
    ['the code is not on origin/main here', { git: git({ codeCommit: () => null }) }, /git fetch/],
    ['an older live build', { git: git({ isAncestor: () => false }) }, /does not contain aaaaaaa/],
    ['a live commit unknown here', { git: git({ isAncestor: () => null }) }, /does not know the live commit bbbbbbb/],
    ['a helper that copies again', { git: git({ fileAt: () => `${NOW}\nconst x = 'UPDATE users SET reset_token = NULL WHERE user = ?';` }) }, /changed or reverted/],
    ['no helper at the live commit', { git: git({ fileAt: () => null }) }, /changed or reverted/],
    ['no commit in the answer', { fetchImpl: res({ build: 'x' }) }, /did not name the commit/],
    ['a commit that is not a SHA', { fetchImpl: res({ commit: 'main; true' }) }, /did not name the commit/],
    ['a 503', { fetchImpl: res({}, 503) }, /answered 503/],
    ['a timeout', { fetchImpl: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } }, /timed out after 10 s/],
  ])('%s → not ok', async (_n, over, says) => {
    const r = await S.liveCheck({ ...base, ...over });
    expect([r.ok, says.test(r.detail), / \[this checkout: HEAD ddddddd\]$/.test(r.detail)]).toEqual([false, true, true]);
  });

  test('the fetch is time-limited', async () => {
    let seen;
    await S.liveCheck({ ...base, fetchImpl: async (u, o) => { seen = o; return res({ commit: LIVE })(); } });
    expect(seen.signal).toBeInstanceOf(AbortSignal);
  });

  test('bumpsOnly: this helper, and none that writes a credential to users or lost its bump', () => {
    expect(S.bumpsOnly(NOW)).toBe(true);
    const bump = 'UPDATE users SET password_version = password_version + 1 WHERE user = ?';
    for (const bad of ['', bump.replace(' WHERE', ', reset_token = NULL WHERE'), `'${bump}' 'UPDATE users SET x = ?'`, '`UPDATE users SET ${sets.join()} WHERE user = ?`']) expect([bad, S.bumpsOnly(bad)]).toEqual([bad, false]);
  });

  test('git itself: the commit that added the file is found on origin/main, also after a later slice deleted it; ancestry the right way round', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credrop-'));
    try {
      const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, encoding: 'utf8', timeout: 10_000 }).trim();
      const commit = (msg) => { g('add', '-A'); g('commit', '-qm', msg, '--allow-empty'); return g('rev-parse', 'HEAD'); };
      g('init', '-q');
      const before = commit('before');
      const G = S.gitOf(dir);
      expect(G.codeCommit()).toBe(null);                                   // no origin/main at all
      g('update-ref', 'refs/remotes/origin/main', before);
      expect(G.codeCommit()).toBe(null);                                   // origin/main without the code
      fs.mkdirSync(path.join(dir, path.dirname(S.LANDED_WITH)), { recursive: true });
      fs.writeFileSync(path.join(dir, S.LANDED_WITH), 'x');
      const code = commit('the code');
      expect(G.codeCommit()).toBe(null);                                   // here, but not landed
      fs.rmSync(path.join(dir, S.LANDED_WITH));
      const later = commit('later');
      expect(G.head()).toBe(later);
      g('update-ref', 'refs/remotes/origin/main', later);
      expect(G.codeCommit()).toBe(code);
      expect([G.isAncestor(code, later), G.isAncestor(code, before), G.isAncestor(code, 'c'.repeat(40))]).toEqual([true, false, null]);
      expect([G.fileAt(code, S.LANDED_WITH), G.fileAt(later, S.LANDED_WITH)]).toEqual(['x', null]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('the file it looks for is the one that landed with the code', () => {
    expect(fs.existsSync(path.join(ROOT, S.LANDED_WITH))).toBe(true);
  });
});

describe('pins', () => {
  test('every stored definition it counts is a column of ref/database.sql: a name that is not would be skipped in silence', () => {
    const dump = read('ref/database.sql');
    const missing = S.DEFS.filter(([t, c]) => {
      const body = dump.match(new RegExp('CREATE TABLE `' + t + '` \\(\\n([\\s\\S]*?)\\n\\) ENGINE='));
      return !body || !new RegExp('^\\s*`' + c + '` ', 'm').test(body[1]);
    });
    expect(missing).toEqual([]);
    expect(new Set(S.DEFS.map(String)).size).toBe(S.DEFS.length);
    expect(read('scripts/usersCredentialColumnsDrop.js')).toContain(`(DEFS: ${S.DEFS.length} columns)`);      // the header's count
    // it covers at least what the last column drop swept
    const last = require('../scripts/usersPasswordColumnDrop').DEFS.map(String);
    expect(last.filter((d) => !S.DEFS.map(String).includes(d))).toEqual([]);
  });

  test('an escape written out before a name is a boundary', () => {
    for (const lead of ['\\n', '\\r\\n', '\\t', '\\b', '\\f', '\\v', '\\0', '\\u000b', '\\x0A', 'user,\\\\n', 'q=%20', '%0A', '%250a', '%25252520']) for (const c of S.COLUMNS) expect([lead, c, S.NAMES_RE.test(`SELECT user,${lead}${c} FROM`)]).toEqual([lead, c, true]);
    for (const no of ['inreset_token', 'my_nreset_token', 'user20reset_token', 'mu000apassword_hash', '\\nreset_token_sent']) expect([no, S.NAMES_RE.test(no)]).toEqual([no, false]);
  });

  test('the pattern reads whole identifiers, in JavaScript and as MySQL gets it', () => {
    const re = new RegExp(S.DEF_PATTERN, 'i');
    for (const yes of ['password_hash', 'NEW.reset_token', '`reset_expires`', '{{users.RESET_TOKEN}}', '["password_hash"]']) expect([yes, S.NAMES_RE.test(yes), re.test(yes)]).toEqual([yes, true, true]);
    for (const no of ['password_version', 'my_reset_token', 'reset_tokens', 'password_hash2', '$reset_token', 'password']) expect([no, S.NAMES_RE.test(no), re.test(no)]).toEqual([no, false, false]);
  });

  test('the record holds what runs, in order; the drop rebuilds; the comments fit', () => {
    const rec = read(S.RECORD);
    expect(rec).toContain(`${S.SQL.lockWait};\n${S.SQL.drop};\n${S.SQL.comment};\n`);
    expect(rec).toContain('NO ROLLBACK OF VALUES');
    expect(S.SQL.drop).toBe('ALTER TABLE `users` DROP COLUMN `password_hash`, DROP COLUMN `reset_token`, DROP COLUMN `reset_expires`, ALGORITHM=INPLACE');
    expect(S.SQL.lockWait).toBe('SET SESSION lock_wait_timeout = 5');
    expect(S.SQL.comment).toMatch(/ ALGORITHM=INSTANT$/);
    expect(S.VERSION_NEW.length).toBeLessThanOrEqual(1024);
  });

  test('scripts/userSecretsCreate.js is retired: it can reach no database, and says so', () => {
    const src = read('scripts/userSecretsCreate.js');
    expect(src).not.toMatch(/mysql|dotenv|sql-proxy|process\.env/);
    expect(src.slice(src.indexOf('if (require.main'))).toMatch(/^if \(require\.main === module\) \{[^\n]*\n {2}console\.log\(REFUSED\);\n {2}process\.exitCode = 1;\n\}\n$/);
    const { DDL, REFUSED } = require('../scripts/userSecretsCreate');
    expect(REFUSED).toMatch(/^NO-GO — this script is retired/);
    expect(read('ref/migrations/2026-12-24_user_secrets_create.sql')).toContain(`${DDL};`);
  });
});
