// tests/systemAlertsSentToOperatorComments.mysql.test.js
//
// Tenancy E2 on a REAL MySQL — scripts/systemAlertsSentToOperatorComments.js,
// the comment-only migration of system_alerts.sent_to_operator_at and
// sent_to_operator_by. What only an engine can show:
//   - MySQL 8.4 takes both MODIFY COLUMN statements with ALGORITHM=INSTANT
//     (a server that could not would refuse them: the script's NO-GO);
//   - nothing but the two comments changes: every column of the table reads
//     back with the type, nullability, default, EXTRA, character set,
//     collation and place it had, SHOW CREATE TABLE differs in the two
//     comment strings alone, the table is the same InnoDB table (its id is
//     unchanged: no rebuild) and every row holds what it held;
//   - a column that is really of another shape — a default, a precision,
//     another place — is refused with nothing altered;
//   - a run that stopped after the first statement resumes with the second.
// The table is the one ref/database.sql holds, brought to the state the FIRST
// migration leaves by that migration's own script.
//
// It builds and drops system_alerts in its OWN database: give it one no other
// twin uses.
//
//   YC_TEN_E2C_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_ten_e2c_test \
//     npx jest --runTestsByPath tests/systemAlertsSentToOperatorComments.mysql.test.js
//
// Unset, or refused by tests/helpers/twinUrl.js (port 3306, no port, a
// database not named *_test), the suite is skipped and nothing connects. It
// changes no server global. Every wait is bounded. Only `//` comments here.
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEN_E2C_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_E2C_MYSQL_URL) {
  console.warn(`[systemAlertsSentToOperatorComments.mysql] YC_TEN_E2C_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const M = require('../scripts/systemAlertsSentToOperatorComments');
const FIRST = require('../scripts/systemAlertsSentToOperatorMigrate');

const [AT, BY] = ['sent_to_operator_at', 'sent_to_operator_by'];
const NOT_AS_LEFT = 'NO-GO — a column is not as the first migration left it (above); this script alters nothing it does not know. Nothing was changed.';

// One table of ref/database.sql: its CREATE, its keys and its AUTO_INCREMENT — the three places the dump keeps them.
function ddlFor(table) {
  const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const create = new RegExp('^CREATE TABLE `' + table + '` \\([\\s\\S]*?^\\) ENGINE=.*;$', 'm').exec(dump);   // to the end of its last line: a table COMMENT may hold a semicolon
  if (!create) throw new Error(`ref/database.sql has no table ${table}`);
  const after = (title) => {
    const at = dump.indexOf(`-- ${title} for table \`${table}\`\n`);
    if (at < 0) return null;
    const m = /^ALTER TABLE [\s\S]*?;$/m.exec(dump.slice(at));
    return m ? m[0] : null;
  };
  return [create[0], after('Indexes'), after('AUTO_INCREMENT')].filter(Boolean);
}

d('tenancy E2 on a real MySQL — the comment-only migration', () => {
  let pool;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  // Everything information_schema says of every column, in place order.
  const columns = async () => q(
    `SELECT COLUMN_NAME AS name, ORDINAL_POSITION AS pos, COLUMN_TYPE AS type, DATA_TYPE AS dataType, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            DATETIME_PRECISION AS datetimePrecision, NUMERIC_PRECISION AS numericPrecision, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, COLUMN_KEY AS colKey,
            GENERATION_EXPRESSION AS genExpr, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'system_alerts' ORDER BY ORDINAL_POSITION`);
  const withoutComments = (cols) => cols.map(({ comment: _c, ...rest }) => rest);
  const commentsOf = async () => Object.fromEntries((await columns()).filter((c) => [AT, BY].includes(c.name)).map((c) => [c.name, c.comment]));
  const showCreate = async () => (await q('SHOW CREATE TABLE system_alerts'))[0]['Create Table'];
  // The InnoDB table's own id: a rebuild (ALGORITHM=COPY, or an in-place rebuild) gives the table a new one.
  const tableId = async () => (await q('SELECT TABLE_ID AS id FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), \'/system_alerts\')'))[0].id;
  const rows = async () => q(`SELECT id, title, message, created_at, ${AT} AS at, ${BY} AS \`by\` FROM system_alerts ORDER BY id`);
  // A script on ONE connection, as its CLI runs it.
  async function runScript(script, apply) {
    const conn = await pool.getConnection();
    const out = [];
    try { return { ...(await script.run(conn, { apply, say: (l) => out.push(String(l)) })), out: out.join('\n') }; } finally { conn.release(); }
  }
  const migrate = (apply) => runScript(M, apply);
  // The table as the FIRST migration leaves it, whatever ref/database.sql holds today, with three rows: one never
  // sent, one a person sent, one the sweep sent.
  async function asFirstLeftIt() {
    await q('DROP TABLE IF EXISTS system_alerts');
    for (const sql of ddlFor('system_alerts')) await q(sql);
    const have = (await columns()).map((c) => c.name);
    for (const c of [BY, AT]) if (have.includes(c)) await q(`ALTER TABLE system_alerts DROP COLUMN ${c}`);
    const first = await runScript(FIRST, true);
    if (!first.ok) throw new Error('the first migration did not apply: ' + first.line);
    const add = (n, at, by) => q(`INSERT INTO system_alerts (source, kind, group_key, severity, title, message, created_at, ${AT}, ${BY}) VALUES ('app', 'route_500', ?, 'error', ?, 'TypeError: x is not a function', '2026-12-31 08:00:00', ?, ?)`,
      [`route_500:GET /api/x/${n}`, `A request failed (${n})`, at, by]);
    await add(1, null, null);
    await add(2, '2026-12-31 09:00:00', 6);
    await add(3, '2026-12-31 09:15:00', null);
  }

  beforeAll(async () => {
    const admin = await mysql.createConnection({ ...TWIN.config, database: undefined, connectTimeout: 10000 });
    try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`); } finally { await admin.end(); }
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z', connectTimeout: 10000 });
  }, 60000);

  afterAll(async () => {
    if (pool) {
      await q('DROP TABLE IF EXISTS system_alerts').catch(() => {});
      await pool.end();
    }
  }, 60000);

  beforeEach(async () => { await asFirstLeftIt(); }, 60000);

  test('the world: MySQL 8.4, and the table as the first migration left it — the two columns last, with that migration\'s comments', async () => {
    const [{ v }] = await q('SELECT VERSION() AS v');
    expect(v).toMatch(/^8\.4\./);
    const cols = await columns();
    expect(cols.slice(-2).map((c) => [c.name, c.type, c.nullable, c.dflt, c.extra, c.comment])).toEqual(M.COLUMNS.map((c) => [c.name, c.type, 'YES', null, '', c.was]));
    expect(cols[cols.length - 3].name).toBe('created_at');
  }, 30000);

  test('CHECK: GO with the plan of two statements, and nothing is written', async () => {
    const before = [await columns(), await showCreate(), await tableId()];
    const r = await migrate(false);
    expect([r.ok, r.changed]).toEqual([true, []]);
    expect(r.line).toMatch(/^GO — CHECK passed, nothing written\. Next: /);
    expect(r.out).toContain(`Plan (2 statements):\n${M.ALTERS[0]};\n${M.ALTERS[1]};\n`);
    expect([await columns(), await showCreate(), await tableId()]).toEqual(before);
  }, 30000);

  test('--apply: MySQL takes both statements with ALGORITHM=INSTANT; ONLY the two comments change — every column\'s type, nullability, default, EXTRA and place, the table itself and every row stay as they were', async () => {
    const colsBefore = await columns();
    const createBefore = await showCreate();
    const idBefore = await tableId();
    const rowsBefore = await rows();
    expect(rowsBefore.map((r) => [r.id, r.at === null, r.by])).toEqual([[1, true, null], [2, false, 6], [3, false, null]]);

    const r = await migrate(true);
    expect([r.ok, r.changed, r.line]).toEqual([true, [AT, BY], `GO — comments rewritten. Next: the same on every other tenant schema (${M.RUNNER} --apply runs them all). Nothing depends on them: no deploy waits for this (any commit regenerates ref/database.sql).`]);

    const colsAfter = await columns();
    // every column, everything but the comment: identical
    expect(withoutComments(colsAfter)).toEqual(withoutComments(colsBefore));
    // the comments: the two rewritten, every other column's untouched
    expect(colsAfter.map((c) => [c.name, c.comment])).toEqual(colsBefore.map((c) => {
      const def = M.COLUMNS.find((x) => x.name === c.name);
      return [c.name, def ? def.comment : c.comment];
    }));
    // SHOW CREATE TABLE differs in the two comment strings alone
    const quoted = (s) => `'${s.replace(/'/g, "''")}'`;
    let expected = createBefore;
    for (const c of M.COLUMNS) {
      expect(expected.split(quoted(c.was))).toHaveLength(2);
      expected = expected.replace(quoted(c.was), () => quoted(c.comment));
    }
    expect(await showCreate()).toBe(expected);
    // the same InnoDB table (no rebuild) holding the same rows
    expect(await tableId()).toBe(idBefore);
    expect(await rows()).toEqual(rowsBefore);
    // the columns still take what the code writes: a person's send, the sweep's stamp, and NULL again
    await q(`UPDATE system_alerts SET ${AT} = UTC_TIMESTAMP(), ${BY} = 7 WHERE id = 1`);
    await q(`UPDATE system_alerts SET ${AT} = NULL, ${BY} = NULL WHERE id = 2`);
    expect((await rows()).map((x) => [x.id, x.at === null, x.by])).toEqual([[1, false, 7], [2, true, null], [3, false, null]]);
  }, 60000);

  test('run again: GO, nothing to apply, nothing sent to the table', async () => {
    await migrate(true);
    const before = [await columns(), await showCreate(), await tableId()];
    for (const apply of [false, true]) {
      const r = await migrate(apply);
      expect([r.ok, r.changed, r.line]).toEqual([true, [], 'GO — the two comments are in place; nothing to apply. Nothing depends on them: no deploy waits for this.']);
    }
    expect([await columns(), await showCreate(), await tableId()]).toEqual(before);
  }, 60000);

  test('a run that stopped after the first statement: the next rewrites the second and nothing else', async () => {
    await q(M.ALTERS[0]);
    expect(await commentsOf()).toEqual({ [AT]: M.COLUMNS[0].comment, [BY]: M.COLUMNS[1].was });
    const check = await migrate(false);
    expect(check.out).toContain(`Plan (1 statement):\n${M.ALTERS[1]};\n`);
    const r = await migrate(true);
    expect([r.ok, r.changed]).toEqual([true, [BY]]);
    expect(await commentsOf()).toEqual({ [AT]: M.COLUMNS[0].comment, [BY]: M.COLUMNS[1].comment });
  }, 60000);

  const REAL_DIFFERENCES = [
    ['a default on the id', `ALTER TABLE system_alerts MODIFY COLUMN ${BY} int DEFAULT 0 COMMENT ?`, 1, `system_alerts.${BY} DEFAULT 0, expected NULL`],
    ['a precision on the time', `ALTER TABLE system_alerts MODIFY COLUMN ${AT} datetime(3) DEFAULT NULL COMMENT ?`, 0, `system_alerts.${AT} is datetime(3), expected datetime`],
    ['the time as a timestamp', `ALTER TABLE system_alerts MODIFY COLUMN ${AT} timestamp NULL DEFAULT NULL COMMENT ?`, 0, `system_alerts.${AT} is timestamp, expected datetime`],
    ['a time that updates itself', `ALTER TABLE system_alerts MODIFY COLUMN ${AT} datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT ?`, 0, `system_alerts.${AT} EXTRA on update CURRENT_TIMESTAMP, expected none`],
    ['an unsigned id', `ALTER TABLE system_alerts MODIFY COLUMN ${BY} int unsigned DEFAULT NULL COMMENT ?`, 1, `system_alerts.${BY} is int unsigned, expected int`],
    ['the id moved to another place', `ALTER TABLE system_alerts MODIFY COLUMN ${BY} int DEFAULT NULL COMMENT ? AFTER id`, 1, `system_alerts.${BY} is not directly after ${AT}`],
    ['a comment nobody wrote here', `ALTER TABLE system_alerts MODIFY COLUMN ${BY} int DEFAULT NULL COMMENT 'someone else''s words'`, null, `system_alerts.${BY} has a comment that is neither the first migration's nor this one's`],
    ['the second column dropped', `ALTER TABLE system_alerts DROP COLUMN ${BY}`, null, `system_alerts.${BY} is not there — the first migration (scripts/systemAlertsSentToOperatorMigrate.js) has not run here`],
  ];
  test.each(REAL_DIFFERENCES)('a column that is really different (%s): NO-GO on CHECK and on --apply, and nothing is altered', async (_n, sql, keepCommentOf, problem) => {
    await q(sql, keepCommentOf === null ? [] : [M.COLUMNS[keepCommentOf].was]);
    const before = [await columns(), await showCreate()];
    for (const apply of [false, true]) {
      const r = await migrate(apply);
      expect([r.ok, r.changed, r.line]).toEqual([false, [], NOT_AS_LEFT]);
      expect(r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4))).toContain(problem);
    }
    expect([await columns(), await showCreate()]).toEqual(before);
  }, 60000);

  test('a database that is not a YisraCase schema (no system_alerts): NO-GO, nothing created', async () => {
    await q('DROP TABLE system_alerts');
    for (const apply of [false, true]) {
      const r = await migrate(apply);
      expect([r.ok, r.line]).toEqual([false, 'NO-GO — system_alerts is not a base table in this database: this is not a YisraCase schema. Nothing was changed.']);
    }
    expect(await q("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'system_alerts'")).toEqual([{ n: 0 }]);
  }, 30000);

  test('the session: lock_wait_timeout is 5 on the script\'s connection and the server\'s own value is untouched', async () => {
    const [{ g: globalBefore }] = await q('SELECT @@GLOBAL.lock_wait_timeout AS g');
    const conn = await pool.getConnection();
    try {
      await M.run(conn, { apply: false, say: () => {} });
      const [[s]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS s, @@SESSION.time_zone AS tz');
      expect([s.s, s.tz]).toEqual([5, '+00:00']);
    } finally { conn.destroy(); }
    expect((await q('SELECT @@GLOBAL.lock_wait_timeout AS g'))[0].g).toBe(globalBefore);
  }, 30000);
});
