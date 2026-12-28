/**
 * AI user A1 — scripts/aiUserA1AddColumn.js, against a scripted connection.
 *
 * What a mock CAN show: the statements the script would run and in what
 * order, that CHECK sends no ALTER, that --apply adds the column only when it
 * is absent, that a column of another shape stops the run before the write,
 * and that the migration file holds the script's own statement. That MySQL
 * accepts the statement and reads it back as written is the twin's:
 * tests/userKind.mysql.test.js.
 *
 * Run:  npx jest --runTestsByPath tests/aiUserA1.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const M = require('../scripts/aiUserA1AddColumn');

const GC = 'utf8mb4_general_ci';
const KEY = 'users.ai_as_staff';
const TABLE = { coll: GC, engine: 'InnoDB', rowFormat: 'Dynamic', n: 9 };
const asWritten = () => ({ type: 'tinyint(1)', nullable: 'NO', dflt: '0', coll: null, extra: '', comment: M.COLUMN.comment });

/** A connection over a `users` table; an ALTER adds the column exactly as the script wrote it. */
function fakeConn({ present = null, table = TABLE, userType = { type: 'tinyint(1)', nullable: 'NO' }, triggers = [], aiRows = 0, earlier = [], stray = 0, on = 0, failOn = false, mangle = false } = {}) {
  const state = { col: present };
  const sent = [];
  return {
    state, sent,
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      sent.push(flat);
      if (/^SET SESSION /.test(flat)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(flat)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/FROM information_schema\.TABLES/.test(flat)) return [table && params[0] === 'users' ? [table] : []];
      if (/FROM information_schema\.TRIGGERS/.test(flat)) return [triggers.map((name) => ({ name }))];
      if (/FROM information_schema\.COLUMNS/.test(flat) && /COLUMN_NAME = 'user_type'/.test(flat)) return [userType ? [userType] : []];
      if (/FROM information_schema\.COLUMNS/.test(flat)) return [state.col && `${params[0]}.${params[1]}` === KEY ? [state.col] : []];
      if (flat === 'SELECT COUNT(*) AS n FROM users WHERE user_type = 2') return [[{ n: aiRows }]];
      if (flat === 'SELECT user FROM users WHERE user_type = 2 ORDER BY user LIMIT 20') return [earlier.map((user) => ({ user }))];
      if (flat === 'SELECT COUNT(*) AS n FROM users WHERE ai_as_staff <> 0 AND user_type <> 2') return [[{ n: stray }]];
      if (flat === 'SELECT COUNT(*) AS n FROM users WHERE ai_as_staff <> 0') return [[{ n: on }]];
      const m = flat.match(/^ALTER TABLE users ADD COLUMN ai_as_staff tinyint\(1\) NOT NULL DEFAULT 0 COMMENT '(.*)', ALGORITHM=INSTANT$/);
      if (m) {
        if (failOn) { const e = new Error('Lock wait timeout exceeded'); e.code = 'ER_LOCK_WAIT_TIMEOUT'; throw e; }
        state.col = { ...asWritten(), comment: m[1].replace(/''/g, "'") };
        if (mangle) state.col.comment = '';     // a server that took the ALTER and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const run = async (conn, apply, extra = {}) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l), ...extra }); return { ...r, out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));

describe('the column', () => {
  test('what it is: tinyint(1) NOT NULL DEFAULT 0 with a comment, on users', () => {
    expect([M.COLUMN.table, M.COLUMN.name, M.COLUMN.type, M.COLUMN.dflt]).toEqual(['users', 'ai_as_staff', 'tinyint(1)', '0']);
    expect(M.COLUMN.comment.length).toBeGreaterThan(40);
    expect(M.COLUMN.comment.length).toBeLessThanOrEqual(1024);     // MySQL's column-comment limit
    expect(M.ALTER).toMatch(/^ALTER TABLE users ADD COLUMN ai_as_staff tinyint\(1\) NOT NULL DEFAULT 0 COMMENT '.+', ALGORITHM=INSTANT$/);
  });

  test('the comment says what the switch is and that it means nothing unless user_type = 2', () => {
    expect(M.COLUMN.comment).toContain('show as staff');
    expect(M.COLUMN.comment).toContain('Means nothing unless user_type = 2');
    expect(require('../lib/userKind').AI).toBe(2);     // the number the script and the comment spell out
  });

  test('ref/database.sql: users has no trigger', () => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    expect(dump).not.toMatch(/CREATE TRIGGER [^\n]* ON `users`/);
  });

  test('the dated migration file holds the script\'s statement, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_ai_user_a1_ai_as_staff.sql'), 'utf8');
    expect(body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l))).toEqual([M.ALTER + ';']);
  });
});

describe('CHECK (no --apply)', () => {
  test('absent: the plan is printed, GO, and no ALTER was sent', async () => {
    const conn = fakeConn({ aiRows: 0 });
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, false, 'GO — CHECK passed, nothing written. Next: node scripts/aiUserA1AddColumn.js --apply']);
    expect(r.out).toContain('Plan (1 statement):\n' + M.ALTER + ';');
    expect(r.out).toContain('  · users: about 9 rows, ROW_FORMAT=Dynamic; AI users (user_type = 2) today: 0');
    expect(alters(conn)).toEqual([]);
    expect(conn.state.col).toBeNull();
  });

  test('the next command names the schema the run was pointed at', async () => {
    const r = await run(fakeConn(), false, { self: 'node scripts/aiUserA1AddColumn.js --database t2' });
    expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/aiUserA1AddColumn.js --database t2 --apply');
  });

  test('present as written: GO, nothing to apply, and the grants step is named', async () => {
    const r = await run(fakeConn({ present: asWritten() }), false);
    expect([r.ok, r.line]).toEqual([true, 'GO — the column is in place as expected; nothing to apply. Next: the same on every other tenant schema (--database <schema>), then land + deploy AI user A1.']);
  });

  test('present, with the switch on for a row that is not an AI user: NO-GO', async () => {
    const r = await run(fakeConn({ present: asWritten(), stray: 2 }), false);
    expect([r.ok, r.line]).toEqual([false, 'NO-GO — 2 row(s) that are not an AI user have ai_as_staff set. Nothing was changed. Paste this output to Claude.']);
  });
});

describe('--apply', () => {
  test('absent, and a row already reads user_type = 2 (a person, until this slice): NO-GO naming the ids, CHECK and --apply alike, no ALTER', async () => {
    for (const apply of [false, true]) {
      const conn = fakeConn({ aiRows: 2, earlier: [4, 11] });
      const r = await run(conn, apply);
      expect([r.ok, r.added]).toEqual([false, false]);
      expect(r.line).toMatch(/^NO-GO — users row\(s\) 4, 11 already read user_type = 2\./);
      expect(r.line).toContain('Nothing was changed.');
      expect(alters(conn)).toEqual([]);
    }
  });

  test('present: rows of user_type = 2 are AI users and stop nothing', async () => {
    const r = await run(fakeConn({ present: asWritten(), aiRows: 2, earlier: [4, 11] }), true);
    expect(r.ok).toBe(true);
  });

  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('absent: the one ALTER, verified, GO', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect(alters(conn)).toEqual([M.ALTER]);
    expect([r.ok, r.added]).toEqual([true, true]);
    expect(r.out).toContain('  ✓ verified: the column reads back exactly as written — tinyint(1), NOT NULL, default 0, comment — and every row is 0');
    expect(r.line).toBe('GO — migration applied. Next: the same on every other tenant schema (--database <schema>), then land + deploy AI user A1 (any commit regenerates ref/database.sql).');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const again = await run(conn, true);
    expect([again.ok, again.added, alters(conn)]).toEqual([true, false, []]);
  });

  test('the ALTER fails: NO-GO, nothing added', async () => {
    const conn = fakeConn({ failOn: true });
    const r = await run(conn, true);
    expect([r.ok, r.added, conn.state.col]).toEqual([false, false, null]);
    expect(r.line).toBe('NO-GO — adding users.ai_as_staff failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER adds nothing. Re-run node scripts/aiUserA1AddColumn.js (CHECK), then --apply.');
  });

  test('a column that is there with another shape: NO-GO before the write — nothing is added, nothing altered', async () => {
    for (const [what, row, says] of [
      ['type', { ...asWritten(), type: 'int' }, 'users.ai_as_staff is int, not tinyint(1)'],
      ['nullable', { ...asWritten(), nullable: 'YES' }, 'users.ai_as_staff is nullable'],
      ['default', { ...asWritten(), dflt: '1' }, 'users.ai_as_staff has the default "1", not 0'],
      ['no default', { ...asWritten(), dflt: null }, 'users.ai_as_staff has the default null, not 0'],
      ['collation', { ...asWritten(), coll: GC }, 'users.ai_as_staff has the collation utf8mb4_general_ci — a number has none'],
      ['extra', { ...asWritten(), extra: 'VIRTUAL GENERATED' }, 'users.ai_as_staff carries "VIRTUAL GENERATED"'],
      ['comment', { ...asWritten(), comment: 'something else' }, 'users.ai_as_staff has another comment'],
    ]) {
      const conn = fakeConn({ present: row });
      const r = await run(conn, true);
      expect([what, r.ok, r.added, alters(conn)]).toEqual([what, false, false, []]);
      expect([what, r.out.includes(says)]).toEqual([what, true]);
      expect([what, r.line]).toEqual([what, 'NO-GO — the column is there with another shape (above); this script never alters a column. Nothing was changed.']);
    }
  });

  test('a column that does not read back as written after the ALTER: NO-GO, do not deploy', async () => {
    const conn = fakeConn({ mangle: true });
    const r = await run(conn, true);
    expect([r.ok, r.added]).toEqual([false, true]);
    expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
    expect(r.out).not.toContain('verified: the column reads back exactly as written');
  });

  test('a row that reads the switch on straight after the ALTER: NO-GO', async () => {
    const r = await run(fakeConn({ on: 1 }), true);
    expect([r.ok, r.line]).toEqual([false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.']);
    expect(r.out).toContain('1 row(s) read ai_as_staff <> 0 straight after the column was added');
  });

  test('a base the script does not expect: NO-GO, nothing sent', async () => {
    for (const [what, opts, says] of [
      ['the table missing', { table: null }, 'the table users does not exist in this database'],
      ['another collation', { table: { ...TABLE, coll: 'utf8mb4_0900_ai_ci' } }, "users's collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci"],
      ['another engine', { table: { ...TABLE, engine: 'MyISAM' } }, "users is MyISAM, not InnoDB — ALGORITHM=INSTANT is InnoDB's"],
      ['a compressed table', { table: { ...TABLE, rowFormat: 'Compressed' } }, 'users is ROW_FORMAT=Compressed — an instant ADD COLUMN is refused there'],
      ['no user_type', { userType: null }, 'users.user_type does not exist — the column this switch belongs to'],
      ['a nullable user_type', { userType: { type: 'tinyint(1)', nullable: 'YES' } }, "users.user_type is nullable — lib/userKind.js's SQL rests on NOT NULL"],
      ['a trigger on users', { triggers: ['users_bu'] }, 'users has 1 trigger(s) (users_bu) — it had none when this script was written; read them before adding a column'],
    ]) {
      const conn = fakeConn(opts);
      const r = await run(conn, true);
      expect([what, r.ok, alters(conn)]).toEqual([what, false, []]);
      expect([what, r.out.includes(says)]).toEqual([what, true]);
      expect([what, r.line]).toEqual([what, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
    }
  });
});

describe('the command line', () => {
  test('nothing, --apply, --database <schema>, both; anything else is refused', () => {
    expect(M.parseArgs([])).toEqual({ apply: false, database: null });
    expect(M.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(M.parseArgs(['--database', 't2'])).toEqual({ apply: false, database: 't2' });
    expect(M.parseArgs(['--apply', '--database', 'yc_t2'])).toEqual({ apply: true, database: 'yc_t2' });
    for (const bad of [['--aply'], ['--apply', '--apply'], ['--database'], ['--database', 'a b'], ['--database', 'x`y'], ['--database', 'a', '--database', 'b'], ['x']]) {
      expect([bad, typeof M.parseArgs(bad).error]).toEqual([bad, 'string']);
    }
  });

  test('requiring the script connects to nothing: the CLI runs only as the main module', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'aiUserA1AddColumn.js'), 'utf8');
    expect(src.indexOf('if (require.main === module) {')).toBeGreaterThan(0);
    expect(src.indexOf("require('mysql2')")).toBeGreaterThan(src.indexOf('if (require.main === module) {'));
    expect(src.indexOf("require('dotenv')")).toBeGreaterThan(src.indexOf('if (require.main === module) {'));
  });
});
