// tests/mcpItemNotices.migrate.test.js
//
// "From your AI", slice A — scripts/mcpItemNoticesMigrate.js, against a
// scripted connection.
//
// What a mock CAN show: the statement the script would run, that CHECK sends
// no CREATE, that --apply creates the table only when it is absent, that a
// table of another shape or a base the script does not expect stops the run
// before the first write, that the comments say what the code holds a row to,
// that the migration file holds the script's own statement, and that the
// per-tenant runner (services/platform/migrateTenants.js) accepts the script.
// That MySQL accepts the statement, reads it back as written and enforces the
// three CHECK constraints is the twin's: tests/aiInbox.mysql.test.js.
//
// ref/database.sql is read here for what the columns hold (the ids of users,
// mcp_snippets and mcp_drafts). Nothing below says whether the dump holds
// mcp_item_notices: it does only once the migration has run and a commit has
// regenerated it, and this suite passes before and after.
//
// Only `//` comments in this file.
// Run:  npx jest --runTestsByPath tests/mcpItemNotices.migrate.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/mcpItemNoticesMigrate');
const S = require('../services/aiInbox');

const GC = 'utf8mb4_general_ci';
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'mcpItemNoticesMigrate.js');
const RECORD = path.join(ROOT, 'ref', 'migrations', '2026-12-30_mcp_item_notices.sql');
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// The table as information_schema would report it once the script's own CREATE has run.
function asWritten() {
  return {
    table: { coll: GC, comment: M.SHAPE.comment, engine: 'InnoDB' },
    columns: M.SHAPE.columns.map((c) => ({ ...c })),
    indexes: Object.entries(M.INDEXES).flatMap(([name, i]) => i.cols.map((col, n) => ({ name, col, seq: n + 1, nonUnique: i.unique ? 0 : 1 }))),
    fks: [],
    // as MySQL 8.4 stores a clause: introducers and escaped quotes (the script reads them through checkText)
    checks: Object.entries(M.CHECKS).map(([name, c]) => ({ name, clause: c.reads.replace(/'([a-z_]+)'/g, "_utf8mb4\\'$1\\'"), enforced: 'YES' })),
  };
}

const HELD = { users: { user: 'tinyint' }, mcp_snippets: { id: 'int' }, mcp_drafts: { id: 'int' } };
// A connection over one database: `table` is null (absent) or the table's rows; a CREATE puts asWritten() there.
function fakeConn({ table = null, dbColl = GC, held = HELD, failCreate = null, mangle = null } = {}) {
  const c = {
    table, sent: [],
    query: async (sql, params = []) => {
      const f = flat(sql);
      c.sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (f === 'SELECT @@collation_database AS coll') return [[{ coll: dbColl }]];
      if (f === 'SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?') {
        const t = held[params[0]];
        return [t && t[params[1]] ? [{ type: t[params[1]] }] : []];
      }
      if (/FROM information_schema\.TABLES WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \?$/.test(f)) return [c.table && params[0] === 'mcp_item_notices' ? [c.table.table] : []];
      if (/FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? ORDER BY ORDINAL_POSITION$/.test(f)) return [c.table ? c.table.columns : []];
      if (/FROM information_schema\.STATISTICS/.test(f)) return [c.table ? c.table.indexes : []];
      if (/FROM information_schema\.KEY_COLUMN_USAGE/.test(f)) return [c.table ? c.table.fks : []];
      if (/FROM information_schema\.TABLE_CONSTRAINTS t JOIN information_schema\.CHECK_CONSTRAINTS c/.test(f)) return [c.table ? c.table.checks : []];
      if (/^CREATE TABLE mcp_item_notices \(/.test(f)) {
        if (failCreate) throw failCreate;
        expect(sql).toBe(M.CREATE_SQL);
        c.table = asWritten();
        if (mangle) mangle(c.table);          // a server that took the CREATE and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + f.slice(0, 160));
    },
  };
  return c;
}
const run = async (conn, apply, extra = {}) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(String(l)), ...extra }); return { ...r, out: out.join('\n') }; };
// Statements that change anything: everything but a SET SESSION and a SELECT.
const writes = (conn) => conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));
const SELF = 'node scripts/mcpItemNoticesMigrate.js';

describe('the table', () => {
  test('what it is: eight columns in this order, with these types — and the four written later take NULL', () => {
    expect(M.TABLE).toBe(S.TABLE);
    expect(M.COLUMNS.map((c) => [c.name, c.type, !!c.notNull])).toEqual([
      ['user_id', 'tinyint', true], ['kind', 'varchar(8)', true], ['item_id', 'int', true],
      ['noticed_at', 'datetime', false], ['flagged_at', 'datetime', false], ['flag_reason', 'varchar(16)', false], ['alerted_at', 'datetime', false], ['created_at', 'datetime', true],
    ]);
    for (const c of M.COLUMNS) expect([c.name, typeof c.comment, c.comment.length > 20, c.comment.length <= 1024]).toEqual([c.name, 'string', true, true]);   // 1024: MySQL's column-comment limit
    expect(M.SHAPE.comment.length).toBeLessThanOrEqual(2048);                                                                                                  // and the table's
    for (const name of ['noticed_at', 'flagged_at', 'flag_reason', 'alerted_at']) expect(M.CREATE_SQL).toContain(`  ${name} ${M.COLUMNS.find((c) => c.name === name).type} DEFAULT NULL COMMENT `);
    expect(M.CREATE_SQL).toContain('  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT ');
    // the longest word of each vocabulary fits its column
    expect(Math.max(...M.KINDS.map((k) => k.length))).toBeLessThanOrEqual(8);
    expect(Math.max(...M.REASONS.map((k) => k.length))).toBeLessThanOrEqual(16);
  });

  test('one key, the primary key (person, kind, item): one row per person and item; no other key and NO foreign key', () => {
    expect(M.INDEXES).toEqual({ PRIMARY: { cols: ['user_id', 'kind', 'item_id'], unique: true } });
    expect(M.FKS).toEqual({});
    expect(M.CREATE_SQL).toContain('  PRIMARY KEY (user_id, kind, item_id),\n');
    expect(M.CREATE_SQL).not.toMatch(/FOREIGN KEY|REFERENCES|\n {2}(UNIQUE )?KEY /);
    expect(M.SHAPE.comment).toContain('No foreign key: item_id names a row of one of two tables, by kind');
    expect(M.COLUMNS.find((c) => c.name === 'item_id').comment).toContain('No foreign key');
  });

  test('the three CHECK constraints, as written — and their words are the service\'s, no other', () => {
    expect(Object.entries(M.CHECKS).map(([n, c]) => [n, c.sql])).toEqual([
      ['ck_mcp_item_notices_kind', "CAST(kind AS CHAR CHARACTER SET binary) IN ('snippet', 'draft')"],
      ['ck_mcp_item_notices_reason', "flag_reason IS NULL OR CAST(flag_reason AS CHAR CHARACTER SET binary) IN ('not_asked', 'wrong', 'other')"],
      ['ck_mcp_item_notices_flag', '(flagged_at IS NULL) = (flag_reason IS NULL)'],
    ]);
    for (const [n, c] of Object.entries(M.CHECKS)) expect(M.CREATE_SQL).toContain(`  CONSTRAINT ${n} CHECK (${c.sql})`);
    expect([...M.KINDS]).toEqual([...S.KINDS]);
    expect([...M.REASONS]).toEqual([...S.REASONS]);
    expect([...S.KINDS]).toEqual(['snippet', 'draft']);
    expect([...S.REASONS]).toEqual(['not_asked', 'wrong', 'other']);
  });

  test('the comments say what the code holds a row to', () => {
    const of = (name) => M.COLUMNS.find((c) => c.name === name).comment;
    expect(of('user_id')).toContain('never a value from a request');
    expect(of('user_id')).toContain('Not always the item\'s owner');
    expect(of('kind')).toContain('snippet | draft, exactly');
    expect(of('item_id')).toContain('mcp_snippets.id when kind is snippet, mcp_drafts.id when draft');
    expect(of('item_id')).toContain('Written only for an item that was waiting for this person at that moment');
    expect(of('noticed_at')).toContain('set once and never changed');
    expect(of('flagged_at')).toContain('set once, with flag_reason');
    expect(of('flag_reason')).toContain('not_asked = I did not ask for this | wrong = it is wrong or misleading | other');
    expect(of('flag_reason')).toContain('never free text');
    expect(of('alerted_at')).toContain('the first time kept');
    expect(of('alerted_at')).toContain('written after its row was found stored in system_alerts');
    expect(of('alerted_at')).toContain('NULL while flagged_at is set: no alert was stored, or the look for it failed or gave no answer in time');
    expect(of('alerted_at')).toContain('the same person flagging the item again then raises it once more');
    expect(M.SHAPE.comment).toContain('when IT was alerted of that flag');
    expect(M.SHAPE.comment).toContain('Ids and times only: no code, no message text, no recipient, never a secret');
    expect(M.SHAPE.comment).toContain('never deleted');
    // no column is for a secret or for content: none is named like one
    expect(M.COLUMNS.map((c) => c.name).filter((n) => /token|secret|password|key|hash|code|body|subject|title|recipient/.test(n))).toEqual([]);
    // the code: noticed_at keeps its first value; the flag is one conditional UPDATE; no DELETE
    const code = fs.readFileSync(path.join(ROOT, 'services', 'aiInbox.js'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).toContain('ON DUPLICATE KEY UPDATE noticed_at = COALESCE(noticed_at, UTC_TIMESTAMP())');
    expect(code).toContain('WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NULL');
    // every UPDATE of the table: the flag, and the ONE that writes alerted_at — on a flagged row of one person, the first time kept
    expect(code.match(/\bUPDATE \$\{TABLE\} SET[^\n]*/g)).toEqual([
      'UPDATE ${TABLE} SET flagged_at = UTC_TIMESTAMP(), flag_reason = ?, noticed_at = COALESCE(noticed_at, UTC_TIMESTAMP())',
      'UPDATE ${TABLE} SET alerted_at = COALESCE(alerted_at, UTC_TIMESTAMP()) ${ALERT_ROW}`, args);',
    ]);
    expect(code).toContain("const ALERT_ROW = 'WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NOT NULL';");
    expect(code).not.toMatch(/\bDELETE\b/);
  });

  test('no DEFAULT CHARSET and no column collation: the table inherits the database\'s (ref/SCHEMA_CONVENTIONS.md)', () => {
    expect(M.CREATE_SQL).not.toMatch(/DEFAULT CHARSET|COLLATE/);
    expect(M.CREATE_SQL.match(/CHARACTER SET/g)).toEqual(['CHARACTER SET', 'CHARACTER SET']);     // the two byte compares of the CHECKs
    expect(M.CREATE_SQL).toMatch(/^CREATE TABLE mcp_item_notices \(\n/);                           // a bare table name
    expect(M.CREATE_SQL).toMatch(/\n\) ENGINE=InnoDB COMMENT='/);
  });

  test('ref/migrations/2026-12-30_mcp_item_notices.sql holds the script\'s own statement, byte for byte, and nothing else that runs', () => {
    const sql = fs.readFileSync(RECORD, 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql).toBe(M.CREATE_SQL + ';\n');
  });

  test('ref/database.sql: the ids the columns hold are the types the table copies; the table itself may or may not be there yet', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
    const tableOf = (name) => {
      const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '` '));
      if (start < 0) return null;
      return lines.slice(start, lines.findIndex((l, i) => i > start && l.startsWith(') ENGINE=')) + 1);
    };
    const col = (table, name) => tableOf(table).find((l) => l.startsWith('  `' + name + '` '));
    expect(col('users', 'user')).toMatch(/^  `user` tinyint NOT NULL/);
    expect(col('mcp_drafts', 'user_id')).toMatch(/^  `user_id` tinyint NOT NULL/);
    expect(col('mcp_snippets', 'id')).toMatch(/^  `id` int NOT NULL/);
    expect(col('mcp_drafts', 'id')).toMatch(/^  `id` int NOT NULL/);
    expect(M.HOLDS).toEqual([['users', 'user', 'tinyint', true], ['mcp_snippets', 'id', 'int', false], ['mcp_drafts', 'id', 'int', false]]);
    // with the table or without it (the dump holds it only after the migration has run): when it is there, its columns are the script's
    const there = tableOf('mcp_item_notices');
    if (there) {
      const names = there.filter((l) => /^  `\w+` /.test(l)).map((l) => /^  `(\w+)` /.exec(l)[1]);
      expect(names).toEqual(M.COLUMNS.map((c) => c.name));
      for (const c of M.COLUMNS) expect([c.name, col('mcp_item_notices', c.name).includes("COMMENT '" + c.comment.replace(/'/g, "''") + "'")]).toEqual([c.name, true]);
    }
  });

  test('the script asks about DATABASE() and qualifies no table with a schema name; it holds no statement that could alter or drop', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/TABLE_SCHEMA = DATABASE\(\)/g).length).toBeGreaterThanOrEqual(2);
    expect(src).not.toMatch(/TABLE_SCHEMA\s*=\s*['"?]/);
    expect(src).not.toMatch(/`[A-Za-z0-9_]+`\.`?(mcp_item_notices|mcp_snippets|mcp_drafts|users)/);
    const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE|INSERT)\b/);
  });
});

describe('CHECK (no --apply)', () => {
  test('absent: the plan is printed, GO, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.created, r.line]).toEqual([true, false, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`]);
    expect(r.out).toContain(`Plan:\n${M.CREATE_SQL}\n`);
    expect(r.out).toContain('mcp_item_notices: absent — to do: create');
    expect(writes(conn)).toEqual([]);
    expect(conn.table).toBeNull();
  });

  test('present as written: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn({ table: asWritten() });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — mcp_item_notices is in place as expected; nothing to apply.']);
    expect(r.out).not.toContain('Plan:');
    expect(writes(conn)).toEqual([]);
  });

  test('the next command names the schema it was run for', async () => {
    const r = await run(fakeConn(), false, { self: `${SELF} --database t2_test` });
    expect(r.line).toBe(`GO — CHECK passed, nothing written. Next: ${SELF} --database t2_test --apply`);
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('absent: the ONE CREATE, verified, GO — and it is the only statement that writes', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([true, true]);
    expect(r.line).toBe('GO — migration applied. Next: the same on every other tenant schema (node scripts/tenants.js migrate scripts/mcpItemNoticesMigrate.js --apply runs them all); any commit then regenerates ref/database.sql.');
    expect(writes(conn)).toHaveLength(1);
    expect(writes(conn)[0]).toBe(flat(M.CREATE_SQL));
    expect(r.out).toContain('✓ verified: mcp_item_notices reads back exactly as written');
    expect(r.out).toContain('the three CHECK constraints');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const r = await run(conn, true);
    expect([r.ok, r.created, r.line]).toEqual([true, false, 'GO — mcp_item_notices is in place as expected; nothing to apply.']);
    expect(writes(conn)).toEqual([]);
  });

  test('the CREATE fails (a lock it would not wait for): NO-GO, nothing left behind, and a re-run does it', async () => {
    const conn = fakeConn({ failCreate: Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) });
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([false, false]);
    expect(r.line).toBe(`NO-GO — CREATE TABLE mcp_item_notices failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed CREATE leaves nothing behind. Re-run ${SELF} (CHECK), then --apply.`);
    expect(conn.table).toBeNull();
    expect((await run(fakeConn(), true)).ok).toBe(true);
  });

  const OTHER_SHAPES = [
    ['a column of another type', (t) => { t.columns.find((c) => c.name === 'user_id').type = 'int'; }, 'mcp_item_notices.user_id is int, expected tinyint'],
    ['a column that refuses NULL', (t) => { t.columns.find((c) => c.name === 'noticed_at').nullable = 'NO'; }, 'mcp_item_notices.noticed_at IS_NULLABLE NO, expected YES'],
    ['a column with another comment', (t) => { t.columns.find((c) => c.name === 'kind').comment = 'kind'; }, 'mcp_item_notices.kind comment differs from the migration file'],
    ['a column too many', (t) => { t.columns.push({ name: 'extra', type: 'int', nullable: 'YES', dflt: null, coll: null, extra: '', comment: '' }); }, /^mcp_item_notices columns are \(/],
    ['a key of other columns', (t) => { t.indexes = t.indexes.filter((i) => i.col !== 'kind'); }, 'mcp_item_notices: index PRIMARY is (user_id, item_id), expected (user_id, kind, item_id)'],
    ['a key too many', (t) => { t.indexes.push({ name: 'idx_x', col: 'kind', seq: 1, nonUnique: 1 }); }, 'mcp_item_notices: unexpected index idx_x'],
    ['a foreign key', (t) => { t.fks = [{ name: 'fk_x', col: 'item_id', refTable: 'mcp_drafts', refCol: 'id' }]; }, /^mcp_item_notices: foreign keys are \[\["fk_x","item_id","mcp_drafts","id"\]\], expected \[\]/],
    ['another table comment', (t) => { t.table.comment = 'notices'; }, 'mcp_item_notices table comment differs from the migration file'],
    ['another collation', (t) => { t.table.coll = 'utf8mb4_0900_ai_ci'; }, 'mcp_item_notices collation utf8mb4_0900_ai_ci, expected utf8mb4_general_ci'],
    ['a CHECK missing', (t) => { t.checks = t.checks.filter((c) => c.name !== 'ck_mcp_item_notices_flag'); }, 'mcp_item_notices: the CHECK constraint ck_mcp_item_notices_flag is missing'],
    ['a CHECK that is not enforced', (t) => { t.checks.find((c) => c.name === 'ck_mcp_item_notices_kind').enforced = 'NO'; }, 'mcp_item_notices: the CHECK constraint ck_mcp_item_notices_kind is NOT ENFORCED'],
    ['a CHECK with another clause', (t) => { t.checks.find((c) => c.name === 'ck_mcp_item_notices_kind').clause = "(`kind` in (_utf8mb4\\'snippet\\',_utf8mb4\\'draft\\'))"; }, /^mcp_item_notices: the CHECK constraint ck_mcp_item_notices_kind reads \(`kind` in \('snippet','draft'\)\), expected /],
    ['a CHECK too many', (t) => { t.checks.push({ name: 'ck_x', clause: '(`item_id` > 0)', enforced: 'YES' }); }, 'mcp_item_notices: unexpected CHECK constraint ck_x'],
  ];
  test.each(OTHER_SHAPES)('a table that is there with %s: NO-GO before the first write — nothing created, nothing altered', async (_n, change, problem) => {
    for (const apply of [false, true]) {
      const table = asWritten(); change(table);
      const conn = fakeConn({ table });
      const r = await run(conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([false, false, 'NO-GO — mcp_item_notices is there with another shape (above); this script never alters a table. Nothing was changed.']);
      const said = r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4));
      expect(said.some((l) => (typeof problem === 'string' ? l === problem : problem.test(l)))).toBe(true);
      expect(writes(conn)).toEqual([]);
    }
  });

  test.each(OTHER_SHAPES.slice(9))('a result that does not read back as written (%s): NO-GO, do not deploy', async (_n, change) => {
    const conn = fakeConn({ mangle: change });
    const r = await run(conn, true);
    expect([r.ok, r.created, r.line]).toEqual([false, true, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.']);
  });

  test.each([
    ['a database on another collation', { dbColl: 'utf8mb4_0900_ai_ci' }, /default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci/],
    ['no users table', { held: { ...HELD, users: undefined } }, /users\.user is not there/],
    ['a users.user of another type', { held: { ...HELD, users: { user: 'int' } } }, /users\.user is int, expected tinyint/],
    ['an mcp_snippets.id of another type', { held: { ...HELD, mcp_snippets: { id: 'bigint' } } }, /mcp_snippets\.id is bigint, expected int/],
    ['an mcp_drafts.id of another type', { held: { ...HELD, mcp_drafts: { id: 'bigint unsigned' } } }, /mcp_drafts\.id is bigint unsigned, expected int/],
  ])('a base the script does not expect (%s): NO-GO, nothing sent', async (_n, over, problem) => {
    for (const apply of [false, true]) {
      const conn = fakeConn(over);
      const r = await run(conn, apply);
      expect([r.ok, r.line]).toEqual([false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
      expect(r.out).toMatch(problem);
      expect(writes(conn)).toEqual([]);
    }
  });

  test('a schema without the two item tables yet is no problem: the table has no foreign key to them', async () => {
    const conn = fakeConn({ held: { users: HELD.users } });
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([true, true]);
  });

  test('checkText: a stored clause in one spelling', () => {
    expect(M.checkText("(cast(`kind` as char charset binary) in (_utf8mb4\\'snippet\\',_utf8mb4\\'draft\\'))")).toBe(M.CHECKS.ck_mcp_item_notices_kind.reads);
    expect(M.checkText("(cast(`kind` as char charset binary)\n  in (_utf8mb4'snippet',_utf8mb4'draft'))")).toBe(M.CHECKS.ck_mcp_item_notices_kind.reads);
    expect(M.checkText(null)).toBe('');
  });
});

describe('the command line', () => {
  test('the arguments: nothing, --apply, --database <schema> in either order; anything else is refused', () => {
    expect(M.parseArgs([])).toEqual({ apply: false, database: null });
    expect(M.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(M.parseArgs(['--database', 'x_test', '--apply'])).toEqual({ apply: true, database: 'x_test' });
    expect(M.parseArgs(['--apply', '--database', 'x_test'])).toEqual({ apply: true, database: 'x_test' });
    for (const bad of [['--aply'], ['--apply', '--apply'], ['--database'], ['--database', 'a`b'], ['--database', 'a.b'], ['--database', ''], ['--database', 'x', '--database', 'y'], ['x_test'], ['--database', 'a b']]) {
      expect([bad.join(' '), 'error' in M.parseArgs(bad)]).toEqual([bad.join(' '), true]);
    }
  });

  test('an unknown flag is a NO-GO before .env is read and before anything connects', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--aply'], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Unknown or malformed arguments: --aply');
    expect(r.stdout.trim().split('\n').pop()).toBe('NO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.');
    // the arguments are judged first: the lines that load .env and the driver come after the exit
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const cli = src.slice(src.indexOf('if (require.main === module)'));
    expect(cli.indexOf('process.exit(1)')).toBeGreaterThan(0);
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('dotenv')"));
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('mysql2')"));
  });
});

describe('the per-tenant runner takes it (node scripts/tenants.js migrate scripts/mcpItemNoticesMigrate.js)', () => {
  const R = require('../services/platform/migrateTenants');
  const src = fs.readFileSync(SCRIPT, 'utf8');

  test('it is one script directly in scripts/, under its own name, and none the runner refuses by name', () => {
    const got = R.resolveScript('scripts/mcpItemNoticesMigrate.js');
    expect(got.problem == null ? null : got.problem).toBeNull();
    expect(got.rel).toBe('scripts/mcpItemNoticesMigrate.js');
    expect(got.source).toBe(src);
  });

  test('it takes its schema from the environment, has a read-only mode, and reads its port from the environment', () => {
    expect(R.takesSchemaFromEnv(src)).toBe(true);
    expect(R.hasApplyMode(src)).toBe(true);
    expect(R.readsPortFromEnv(src)).toBe(true);
    expect(src).toMatch(/database: args\.database \|\| process\.env\.database/);
    expect(src).toMatch(/port: process\.env\.port \? Number\(process\.env\.port\) : undefined/);
    expect(src).toMatch(/user: admin \|\| process\.env\.user, password: admin \? process\.env\.admin_password : process\.env\.password/);
  });

  test('it loads no app module, so it derives nothing from the wired tenant\'s environment', () => {
    expect(R.usesAppModules(src)).toBe(false);
    expect(src).not.toMatch(/require\(['"]\.\.\/(lib|services|routes|startup)\//);
    expect(src.match(/require\('\.\/[^']+'\)/g)).toEqual(["require('./mcpOauthP1a1Migrate')", "require('./ensure-sql-proxy')"]);
  });
});
