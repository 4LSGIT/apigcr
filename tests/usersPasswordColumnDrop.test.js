/**
 * scripts/usersPasswordColumnDrop.js — every path of run() and liveCheck()
 * over a scripted connection (the script's own module is real; only the DB,
 * git and the network are stand-ins), plus pins on the routes that stopped
 * naming the column. The real-engine run is
 * tests/usersPasswordColumnDrop.mysql.test.js (gated).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const S = require('../scripts/usersPasswordColumnDrop');

const ROOT = path.join(__dirname, '..');
const quiet = { log: () => {} };
const LIVE_OK = async () => ({ ok: true, detail: 'build x contains the commit' });
const LIVE_NO = async () => ({ ok: false, detail: 'live build does not contain the commit' });

const col = (name, type, over = {}) => ({ COLUMN_NAME: name, COLUMN_TYPE: type, IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '',
  CHARACTER_SET_NAME: null, COLLATION_NAME: null, COLUMN_COMMENT: '', ...over });
const COLS = () => [
  col('username', 'varchar(50)', { IS_NULLABLE: 'NO' }), col('user', 'tinyint', { IS_NULLABLE: 'NO', EXTRA: 'auto_increment' }),
  col('allow_sms', 'tinyint(1)', { IS_NULLABLE: 'NO', COLUMN_DEFAULT: '0' }), col('password', 'varchar(255)'),
  col('ringcentral', 'tinyint(1)', { IS_NULLABLE: 'NO' }), col('password_hash', 'varchar(255)'),
  col('roles', "set('it','admin','staff','attorney','automation','form_dev','su')", { IS_NULLABLE: 'NO', COLUMN_DEFAULT: '' }),
];
const NO_PW = () => COLS().filter((x) => x.COLUMN_NAME !== 'password');
const EMPTY_REFS = () => ({ triggers: [], views: [], routines: [], events: [], generated: [], checks: [], indexes: [], fks: [] });

/** A stand-in DB that behaves like the real one for the statements the script sends. */
function db(over = {}) {
  const st = { cols: COLS(), rows: 9, values: { n: 9, held: 9, nohash: 0 }, refs: EMPTY_REFS(), dropWorks: true, clearWorks: true, defCols: [], defHits: {}, ...over };
  const calls = [];
  const txn = [];
  const keyOf = (sql) => Object.keys(S.SQL).find((k) => S.SQL[k] === sql);
  const conn = {
    st, calls, txn,
    async beginTransaction() { txn.push('begin'); },
    async rollback() { txn.push('rollback'); },
    async commit() { txn.push('commit'); },
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.sql;
      calls.push([sql, params]);
      if (st.onQuery) st.onQuery(sql, st);
      switch (keyOf(sql)) {
        case 'who': return [[{ cu: 'app@%', db: 'yc', v: '8.4.11-google' }]];
        case 'columns': return [st.cols.map((c) => ({ ...c }))];
        case 'rows': return [[{ n: st.rows }]];
        case 'values': return [[{ n: st.values.n, held: String(st.values.held), nohash: String(st.values.nohash) }]];
        case 'lockWait': return [{}];
        case 'defCols': return [st.defCols.map(([t, c]) => ({ t, c }))];
        case 'clear': { const n = st.values.held; if (st.clearWorks) st.values = { ...st.values, held: 0, nohash: 0 }; return [{ affectedRows: n }]; }
        case 'drop': if (st.dropWorks) st.cols = st.cols.filter((c) => c.COLUMN_NAME !== 'password'); return [{ info: '' }];
        case 'smokeRow': {
          const row = { user: 0, user_name: 'Automations' };
          if (st.smokeKeepsColumn) row.password = null;
          return [[row]];
        }
        case 'smokeUpd': return [{ affectedRows: st.updMatches === undefined ? 1 : st.updMatches }];
        default: {
          const k = Object.keys(st.refs).find((r) => S.SQL[r] === sql);
          if (k) return [st.refs[k]];
          const def = S.DEFS.find(([t, c]) => S.defCountSql(t, c) === sql);
          if (def) { expect(params).toEqual([S.DEF_PATTERN]); return [[{ n: String(st.defHits[def.join('.')] || 0) }]]; }
          throw new Error('unscripted SQL: ' + sql);
        }
      }
    },
  };
  return conn;
}
const wrote = (c) => c.calls.some(([sql]) => /^(ALTER TABLE|UPDATE)/.test(sql));
const sqlsOf = (c) => c.calls.map(([s]) => s);

describe('run()', () => {
  test('CHECK on the live shape: GO, nothing written, the live check consulted', async () => {
    const c = db();
    let asked = 0;
    const r = await S.run(c, { ...quiet, live: async () => { asked++; return LIVE_OK(); } });
    expect([r.ok, r.state, wrote(c), asked, c.txn]).toEqual([true, 'check', false, 1, []]);
    expect(r.line).toBe('CHECK OK — GO. Next: node scripts/usersPasswordColumnDrop.js --apply');
  });

  test('--apply: lock_wait first, a re-read on that session, the clear, a re-count, the rebuild drop, verified, smoke rolled back', async () => {
    const c = db();
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state]).toEqual([true, 'applied-now']);
    const sqls = sqlsOf(c);
    const lw = sqls.indexOf(S.SQL.lockWait), clear = sqls.indexOf(S.SQL.clear), drop = sqls.indexOf(S.SQL.drop);
    expect(lw).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(lw);
    expect(drop).toBeGreaterThan(clear);
    expect(sqls.slice(lw, clear).filter((s) => s === S.SQL.values).length).toBe(1);    // re-asserted on the writing session
    expect(sqls.slice(clear, drop).filter((s) => s === S.SQL.values).length).toBe(1);  // re-counted after the clear
    expect(sqls.filter((s) => s === S.SQL.drop || s === S.SQL.clear).length).toBe(2);
    expect(c.txn).toEqual(['begin', 'rollback']);                                      // the smoke never commits
    expect(sqls.indexOf(S.SQL.smokeUpd)).toBeGreaterThan(drop);
    expect(c.st.cols.map((x) => x.COLUMN_NAME)).toEqual(NO_PW().map((x) => x.COLUMN_NAME));
    expect(r.line).toBe('APPLIED — GO. users.password is gone. Next: any commit regenerates ref/database.sql (pre-commit hook).');
  });

  test('resumed after the clear (every row already NULL): no UPDATE, the drop runs', async () => {
    const c = db({ values: { n: 9, held: 0, nohash: 0 } });
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state]).toEqual([true, 'applied-now']);
    expect([sqlsOf(c).includes(S.SQL.clear), sqlsOf(c).includes(S.SQL.drop)]).toEqual([false, true]);
  });

  test('a value is back right after the clear (a writer is still live) → NO-GO still-written, NOT dropped', async () => {
    const c = db({ clearWorks: false });
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state, sqlsOf(c).includes(S.SQL.drop)]).toEqual([false, 'still-written', false]);
  });

  test('already dropped: GO, nothing written and no live check, even with --apply', async () => {
    const c = db({ cols: NO_PW() });
    const r = await S.run(c, { apply: true, ...quiet, live: async () => { throw new Error('not consulted'); } });
    expect([r.ok, r.state, wrote(c)]).toEqual([true, 'applied', false]);
    expect(c.calls.some(([s]) => s === S.SQL.values || s === S.SQL.lockWait)).toBe(false);
  });

  test('dropped, but something still names it → NO-GO dropped-dirty', async () => {
    const refs = EMPTY_REFS(); refs.views = [{ name: 'v_old', body: 'select `users`.`password` AS `p` from `users`' }];
    const c = db({ cols: NO_PW(), refs });
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state, wrote(c)]).toEqual([false, 'dropped-dirty', false]);
  });

  test.each([
    ['COLUMN_TYPE', 'varchar(64)'], ['IS_NULLABLE', 'NO'], ['COLUMN_DEFAULT', ''], ['EXTRA', 'DEFAULT_GENERATED'], ['COLUMN_COMMENT', 'someone wrote this'],
  ])('an unexpected %s → NO-GO, nothing written', async (k, v) => {
    const c = db({ cols: COLS().map((x) => (x.COLUMN_NAME === 'password' ? { ...x, [k]: v } : x)) });
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state, wrote(c)]).toEqual([false, 'blocked', false]);
  });

  test.each([
    ['a user with a value and no hash', { values: { n: 9, held: 9, nohash: 1 } }],
    ['the counts disagreeing', { values: { n: 9, held: 9, nohash: 0 }, rows: 10 }],
    ['no password_hash column', { cols: COLS().filter((x) => x.COLUMN_NAME !== 'password_hash') }],
  ])('%s → NO-GO, nothing written', async (_, over) => {
    const c = db(over);
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state, wrote(c)]).toEqual([false, 'blocked', false]);
  });

  test.each([
    ['triggers', { name: 'after_users_update', tbl: 'users', body: 'BEGIN SET @x = NEW.password; END' }],
    ['views', { name: 'v', body: 'select `password` from users' }],
    ['routines', { name: 'p', body: 'BEGIN SELECT password FROM users; END' }],
    ['events', { name: 'e', body: 'UPDATE users SET password = NULL' }],
    ['generated', { name: 'users.x', body: 'sha2(`password`,256)' }],
    ['checks', { name: 'c', body: '(char_length(`password`) > 3)' }],
    ['indexes', { name: 'ix_pw' }],
    ['fks', { name: 'fk_pw' }],
  ])('the sweep: a %s that names it → NO-GO, nothing written', async (kind, row) => {
    const refs = EMPTY_REFS(); refs[kind] = [row];
    const c = db({ refs });
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state, wrote(c)]).toEqual([false, 'blocked', false]);
  });

  test.each(['views', 'routines', 'events'])('the sweep: a %s row whose definition this account cannot read (NULL or empty) → NO-GO', async (kind) => {
    for (const body of [null, '', '  ']) {
      const refs = EMPTY_REFS(); refs[kind] = [{ name: 'hidden', body }];
      const c = db({ refs });
      const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
      expect([body, r.ok, r.state, wrote(c)]).toEqual([body, false, 'blocked', false]);
    }
  });

  test('stored definitions: only the columns that exist are counted; one row saying "password" → NO-GO, nothing written; none → GO', async () => {
    const defCols = [['workflow_steps', 'config'], ['report_definitions', 'sql_text'], ['users', 'username'], ['workflow_steps', 'note']];
    const clean = db({ defCols });
    expect((await S.run(clean, { ...quiet, live: LIVE_OK })).state).toBe('check');
    expect(sqlsOf(clean).filter((s) => s.startsWith('/* pwdrop:def */'))).toEqual([S.defCountSql('report_definitions', 'sql_text'), S.defCountSql('workflow_steps', 'config')]);
    const lines = [];
    const hit = db({ defCols, defHits: { 'workflow_steps.config': 2 } });
    const r = await S.run(hit, { apply: true, log: (x) => lines.push(x), live: LIVE_OK });
    expect([r.ok, r.state, wrote(hit)]).toEqual([false, 'blocked', false]);
    expect(lines.join('\n')).toContain('stored definition workflow_steps.config (2 row(s)');
  });

  test('the stored-definition pattern is the whole-identifier rule, and every swept name is a plain identifier', () => {
    const re = new RegExp(S.DEF_PATTERN, 'i');
    for (const yes of ['SELECT password FROM users', '{"columns":["password"]}', '{{users.password}}']) expect([yes, re.test(yes)]).toEqual([yes, true]);
    for (const no of ['password_hash', 'reset_password_url', 'passwords']) expect([no, re.test(no)]).toEqual([no, false]);
    expect(S.DEFS.length).toBe(25);
    for (const [t, c] of S.DEFS) expect([t, c, /^[a-z_]+$/.test(t) && /^[a-z_]+$/.test(c)]).toEqual([t, c, true]);
  });

  test('the sweep reads whole identifiers: password_hash is another column', async () => {
    const refs = EMPTY_REFS();
    refs.triggers = [{ name: 't1', tbl: 'users', body: 'SET NEW.password_hash = OLD.password_hash; SET @a = old_password; SET @b = password2;' }];
    const c = db({ refs });
    expect((await S.run(c, { ...quiet, live: LIVE_OK })).state).toBe('check');
    for (const yes of ['password', 'NEW.password', '`password`', 'LENGTH(password)', 'PASSWORD', 'password = ?']) expect([yes, S.NAMES_RE.test(yes)]).toEqual([yes, true]);
    for (const no of ['password_hash', '`password_hash`', 'old_password', 'password2', '$password', 'password$']) expect([no, S.NAMES_RE.test(no)]).toEqual([no, false]);
  });

  test('the live backend not confirmed → NO-GO, nothing written, CHECK and --apply alike', async () => {
    for (const apply of [false, true]) {
      const c = db();
      const r = await S.run(c, { apply, ...quiet, live: LIVE_NO });
      expect([apply, r.ok, r.state, wrote(c), c.calls.some(([s]) => s === S.SQL.lockWait)]).toEqual([apply, false, 'blocked', false, false]);
    }
  });

  test('the state changes between CHECK and the write (a hashless value appears) → NO-GO changed, nothing written', async () => {
    let reads = 0;
    const c = db({ onQuery: (sql, st) => { if (sql === S.SQL.values && ++reads === 2) st.values = { n: 9, held: 9, nohash: 1 }; } });
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state, wrote(c)]).toEqual([false, 'changed', false]);
  });

  test.each([
    ['the column still there', { dropWorks: false }],
    ['another column changed', { onQuery: (sql, st) => { if (sql === S.SQL.drop) st.cols = st.cols.map((x) => (x.COLUMN_NAME === 'roles' ? { ...x, COLUMN_DEFAULT: 'staff' } : x)); } }],
    ['the column order changed', { onQuery: (sql, st) => { if (sql === S.SQL.drop) st.cols = st.cols.slice().reverse(); } }],
    ['the row count changed', { onQuery: (sql, st) => { if (sql === S.SQL.drop) st.rows = 8; } }],
    ['SELECT * still carrying it', { smokeKeepsColumn: true }],
    ['the one-row UPDATE matching none', { updMatches: 0 }],
  ])('a read-back that does not verify (%s) → NO-GO verify-failed', async (_, over) => {
    const c = db(over);
    const r = await S.run(c, { apply: true, ...quiet, live: LIVE_OK });
    expect([r.ok, r.state]).toEqual([false, 'verify-failed']);
    expect(r.line).toContain(S.RECORD);
  });

  test('no value is ever read: every statement that touches the column counts it or writes NULL', async () => {
    const c = db();
    const lines = [];
    await S.run(c, { apply: true, log: (x) => lines.push(x), live: LIVE_OK });
    const touching = sqlsOf(c).filter((s) => S.NAMES_RE.test(s) && !/information_schema/.test(s) && !s.startsWith('/* pwdrop:def */'));
    expect([...new Set(touching)].sort()).toEqual([S.SQL.values, S.SQL.clear, S.SQL.drop].sort());
    expect(S.SQL.values).toMatch(/^\/\* pwdrop:values \*\/ SELECT COUNT\(\*\) AS n, COALESCE\(SUM\(/);
    expect(S.SQL.values).not.toMatch(/SELECT\s+`?password`?\s*(,|FROM)|GROUP_CONCAT|MIN\(|MAX\(/i);
  });

  test('run() refuses to start without a live check', async () => {
    await expect(S.run(db(), { ...quiet })).rejects.toThrow('a live-build check is required');
  });
});

describe('liveCheck()', () => {
  const MINE = 'a'.repeat(40), LIVE = 'b'.repeat(40);
  const res = (body, status = 200) => async () => ({ ok: status === 200, status, json: async () => body });
  const git = (over = {}) => ({ scriptCommit: () => MINE, isAncestor: (a, b) => (a === MINE && b === LIVE), ...over });
  const base = { url: 'https://app.example/api/version', git: git(), fetchImpl: res({ commit: LIVE }) };

  test('the live commit contains this script\'s commit → ok', async () => {
    expect(await S.liveCheck(base)).toEqual({ ok: true, detail: 'build bbbbbbb contains this script\'s commit aaaaaaa' });
  });

  test('the ancestry question is asked the right way round (script commit, then live commit)', async () => {
    const asked = [];
    await S.liveCheck({ ...base, git: git({ isAncestor: (a, b) => { asked.push([a, b]); return true; } }) });
    expect(asked).toEqual([[MINE, LIVE]]);
  });

  test.each([
    ['a live build without the commit', { git: git({ isAncestor: () => false }) }, /does not contain this script's commit aaaaaaa — deploy main first/],
    ['a live commit this checkout does not know', { git: git({ isAncestor: () => null }) }, /does not know the live commit bbbbbbb — git fetch/],
    ['no commit in the answer', { fetchImpl: res({ build: 'svpcac-1', mtime: 1 }) }, /did not name the commit/],
    ['a commit that is not a SHA', { fetchImpl: res({ commit: 'main; rm -rf' }) }, /did not name the commit/],
    ['a 503', { fetchImpl: res({}, 503) }, /answered 503/],
    ['a timeout', { fetchImpl: async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; } }, /timed out after 10 s/],
    ['an uncommitted script', { git: git({ scriptCommit: () => null }) }, /not committed here/],
  ])('%s → not ok', async (_, over, re) => {
    const r = await S.liveCheck({ ...base, ...over });
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(re);
  });

  test('the fetch is time-limited (an AbortSignal is passed)', async () => {
    let seen;
    await S.liveCheck({ ...base, fetchImpl: async (u, o) => { seen = o; return { ok: true, status: 200, json: async () => ({ commit: LIVE }) }; } });
    expect(seen && seen.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('pins', () => {
  test('the statements, exactly; the expected definition is what prod reads (2026-12-23)', () => {
    expect(S.SQL.clear).toBe('UPDATE `users` SET `password` = NULL WHERE `password` IS NOT NULL');
    expect(S.SQL.drop).toBe('ALTER TABLE `users` DROP COLUMN `password`, ALGORITHM=INPLACE');   // a rebuild: INSTANT would leave the values in the pages
    expect(S.SQL.lockWait).toBe('SET SESSION lock_wait_timeout = 5');
    expect(S.EXPECT).toEqual({ COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '', COLUMN_COMMENT: '' });
    expect(S.SWEEP.map(([, k]) => k)).toEqual(['triggers', 'views', 'routines', 'events', 'generated', 'checks', 'indexes', 'fks']);
  });

  test('the migration record carries the same statements, in order, and no value rollback', () => {
    const rec = fs.readFileSync(path.join(ROOT, S.RECORD), 'utf8');
    expect(rec).toContain(S.SQL.lockWait + ';\n' + S.SQL.clear + ';\n' + S.SQL.drop + ';');
    expect(rec).toContain('APPLIED BY: node scripts/usersPasswordColumnDrop.js --apply');
    expect(rec).toContain('NO ROLLBACK OF VALUES');
  });

  // The backend half: the SQL in the two routes that used to write or read the column no longer names it.
  // (1) every template-literal statement, as a whole identifier; (2) the old fragments, anywhere in the file —
  // a quoted one-line statement included.
  const OLD = [/(^|[^A-Za-z0-9_$.])password\s*=\s*(\?|NULL)/i, /\(\s*password\s+IS\s/i, /password_hash\s*,\s*password([^A-Za-z0-9_$]|$)/i,
    /SELECT[^;`'"]*[\s,(]password\s*(,|FROM)/i];
  // The UPDATE that writes a new hash moved out of both routes into services/mcpOauthTokens.js replacePassword (MCP OAuth P1a-4c):
  // one statement there, held to the same rule.
  test.each([['routes/admin.users.js', 4, 3], ['routes/auth.password.js', 1, 0], ['services/mcpOauthTokens.js', null, 1]])('%s: no SQL names the plaintext column', (rel, n, withHash) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const stmts = src.match(/`\s*(?:SELECT|INSERT|UPDATE|DELETE)[\s\S]*?`/g) || [];
    expect([n === null ? null : stmts.length, stmts.filter((x) => /password_hash/.test(x)).length]).toEqual([n, withHash]);   // null: a file whose statement count is its own business
    expect(stmts.filter((x) => S.NAMES_RE.test(x))).toEqual([]);
    expect(OLD.filter((re) => re.test(src)).map(String)).toEqual([]);
  });
  test('…and those patterns do catch each statement the routes used to carry', () => {
    for (const was of ['SET password_hash = ?,\n           password = ?,', 'password = NULL,', '(password IS NOT NULL)      AS has_password,',
      'password_hash,\n          password)', 'SELECT user, password FROM users']) expect([was, OLD.some((re) => re.test(was))]).toEqual([was, true]);
  });

  test('routes/admin.users.js: the create INSERT binds 18 values (17 fields + the hash); has_password is the hash\'s presence', () => {
    const src = fs.readFileSync(path.join(ROOT, 'routes/admin.users.js'), 'utf8');
    const ins = src.match(/`(INSERT INTO users[\s\S]*?)`/)[1];
    expect((ins.match(/\?/g) || []).length).toBe(18);
    expect(src).toContain('has_password:  !!Number(r.has_hash)');
  });
});
