// tests/systemAlertsSentToOperator.migrate.test.js
//
// Tenancy E1 — scripts/systemAlertsSentToOperatorMigrate.js (two nullable
// columns on system_alerts), against a model connection that answers by SQL
// text and throws on any statement it does not know.
//
// What a mock CAN show: the two statements the script would run, that CHECK
// sends none, that --apply sends only the statement of a column that is
// absent (so a run that stopped after the first resumes with the second),
// that a column of another shape or place — or no table — stops the run before
// the first write, that a second run sends nothing, that the migration file
// holds the script's own statements, and that the per-tenant runner accepts
// the script. That MySQL 8.4 takes the statements with ALGORITHM=INSTANT and
// reads the columns back as the script expects is the twin's:
// tests/systemAlertsSendToOperator.mysql.test.js.
//
// Nothing here says whether ref/database.sql holds the columns: it does only
// once the migration has run and a commit has regenerated the dump.
//
// Only `//` comments in this file.
// Run:  npx jest --runTestsByPath tests/systemAlertsSentToOperator.migrate.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/systemAlertsSentToOperatorMigrate');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'systemAlertsSentToOperatorMigrate.js');
const RECORD = path.join(ROOT, 'ref', 'migrations', '2026-12-31_system_alerts_sent_to_operator.sql');
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const OLD = ['id', 'source', 'kind', 'group_key', 'severity', 'title', 'message', 'context', 'ref_table', 'ref_id', 'dedup_key', 'digested_at', 'resolved_at', 'acked_at', 'acked_by', 'created_at'];
const asColumn = (def) => ({ name: def.name, type: def.type, nullable: 'YES', dflt: null, comment: def.comment });
// The table as information_schema reports it: before the migration, or with the columns named in `have`.
function tableAs(have = []) {
  return {
    rowFormat: 'Dynamic',
    columns: [...OLD.map((name) => ({ name, type: 'datetime', nullable: 'YES', dflt: null, comment: '' })), ...M.COLUMNS.filter((c) => have.includes(c.name)).map(asColumn)],
  };
}

// A connection over one database. An ALTER puts its column directly after the column it names, as the statement defines it.
function fakeConn({ table = tableAs(), failOn = null, mangle = null } = {}) {
  const c = {
    table, sent: [],
    query: async (sql, params = []) => {
      const f = flat(sql);
      c.sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (f === "SELECT ROW_FORMAT AS rowFormat FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'") {
        return [c.table && params[0] === 'system_alerts' ? [{ rowFormat: c.table.rowFormat }] : []];
      }
      if (/FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? ORDER BY ORDINAL_POSITION$/.test(f)) {
        return [c.table && params[0] === 'system_alerts' ? c.table.columns.map((x, i) => ({ ...x, pos: i + 1 })) : []];
      }
      if (/^ALTER TABLE /.test(f)) {
        const def = M.COLUMNS.find((d) => sql === M.ALTERS[M.COLUMNS.indexOf(d)]);
        if (!def) throw new Error('an ALTER that is not one of the script\'s two: ' + f.slice(0, 120));
        if (failOn && failOn.name === def.name) throw failOn.err;
        const at = c.table.columns.findIndex((x) => x.name === def.after);
        c.table.columns.splice(at + 1, 0, asColumn(def));
        if (mangle) mangle(c.table);           // a server that took the ALTER and stored something else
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
const SELF = 'node scripts/systemAlertsSentToOperatorMigrate.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorMigrate.js';
const [AT, BY] = ['sent_to_operator_at', 'sent_to_operator_by'];

describe('the two columns', () => {
  test('what they are: a time and a user id, both NULL by default, one after the other at the end of the table', () => {
    expect(M.TABLE).toBe('system_alerts');
    expect(M.COLUMNS.map((c) => [c.name, c.type, c.after])).toEqual([[AT, 'datetime', 'created_at'], [BY, 'int', AT]]);
    for (const c of M.COLUMNS) expect([c.name, typeof c.comment, c.comment.length > 20, c.comment.length <= 1024]).toEqual([c.name, 'string', true, true]);   // 1024: MySQL's column-comment limit
    expect(M.ALTERS).toHaveLength(2);
    expect(M.ALTERS[0]).toMatch(/^ALTER TABLE system_alerts ADD COLUMN sent_to_operator_at datetime DEFAULT NULL COMMENT '.*' AFTER created_at, ALGORITHM=INSTANT$/);
    expect(M.ALTERS[1]).toMatch(/^ALTER TABLE system_alerts ADD COLUMN sent_to_operator_by int DEFAULT NULL COMMENT '.*' AFTER sent_to_operator_at, ALGORITHM=INSTANT$/);
    // outside the comment's own text: nothing but the one ADD COLUMN
    for (const sql of M.ALTERS) expect(sql.replace(/ COMMENT '.*' AFTER /, ' AFTER ')).not.toMatch(/NOT NULL|INDEX|KEY|REFERENCES|CHECK|;|,.*,/);
  });

  test('the comments say what the code holds a row to', () => {
    const of = (name) => M.COLUMNS.find((c) => c.name === name).comment;
    expect(of(AT)).toContain('by their own act on the System Alerts page (POST /admin/system-alerts/:id/send-to-operator)');
    expect(of(AT)).toContain('its title, message and context');
    expect(of(AT)).toContain('accepted the notice or stored it to go out when the operator reopens');
    expect(of(AT)).toContain('an alert is sent at most once');
    expect(of(AT)).toContain('NULL: never sent that way');
    expect(of(BY)).toContain('the signed-in caller\'s own id, never a value from a request');
    expect(of(BY)).toContain('No foreign key');
    // the code: the ONE statement that writes them — after the send, once, the caller's id bound
    const code = fs.readFileSync(path.join(ROOT, 'routes', 'admin.systemAlerts.js'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(flat(code).match(/UPDATE system_alerts SET sent_to_operator_at[^`]*/g)).toEqual([
      'UPDATE system_alerts SET sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = ? WHERE id = ? AND sent_to_operator_at IS NULL',
    ]);
    expect(code).toContain('[senderId, id]);');
    expect(code).toContain('const senderId = Number(req.auth.userId);');
    expect(code.indexOf('emailService.sendEmail(')).toBeLessThan(code.indexOf('SET sent_to_operator_at = UTC_TIMESTAMP()'));
  });

  test('ref/migrations/2026-12-31_system_alerts_sent_to_operator.sql holds the script\'s own statements, byte for byte, and nothing else that runs', () => {
    const sql = fs.readFileSync(RECORD, 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql).toBe(M.ALTERS.map((s) => `${s};\n`).join(''));
  });

  test('ref/database.sql: created_at is the table\'s last column before the migration; with the columns or without them', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `system_alerts` '));
    expect(start).toBeGreaterThan(0);
    const names = lines.slice(start + 1, lines.findIndex((l, i) => i > start && l.startsWith(') ENGINE='))).filter((l) => /^  `\w+` /.test(l)).map((l) => /^  `(\w+)` /.exec(l)[1]);
    // the dump holds the two columns only after the migration has run: before, the old list; after, the old list and the two
    expect([JSON.stringify(OLD), JSON.stringify([...OLD, AT, BY])]).toContain(JSON.stringify(names));
    expect(M.ANCHOR).toBe('created_at');
    expect(OLD[OLD.length - 1]).toBe(M.ANCHOR);
  });

  test('the script asks about DATABASE() and qualifies no table with a schema name; ALTER … ADD COLUMN is its only statement that writes', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/TABLE_SCHEMA = DATABASE\(\)/g).length).toBe(2);
    expect(src).not.toMatch(/TABLE_SCHEMA\s*=\s*['"?]/);
    expect(src).not.toMatch(/`[A-Za-z0-9_]+`\.`?system_alerts/);
    const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/\b(DROP|DELETE|UPDATE|INSERT|MODIFY|CHANGE|RENAME)\b/);
    expect(code.match(/\bALTER TABLE\b/g)).toHaveLength(1);
  });
});

describe('CHECK (no --apply)', () => {
  test('both absent: the plan is the two statements, GO, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, [], `GO — CHECK passed, nothing written. Next: ${SELF} --apply (every tenant schema at once: ${RUNNER} --apply)`]);
    expect(r.out).toContain(`Plan (2 statements):\n${M.ALTERS[0]};\n${M.ALTERS[1]};\n`);
    expect(r.out).toContain(`system_alerts: ${AT} absent — to add; ${BY} absent — to add`);
    expect(writes(conn)).toEqual([]);
    expect(conn.table.columns.map((x) => x.name)).toEqual(OLD);
  });

  test('both present as written: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn({ table: tableAs([AT, BY]) });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy the code.']);
    expect(r.out).not.toContain('Plan');
    expect(writes(conn)).toEqual([]);
  });

  test('the first present, the second absent (a run that stopped): the plan is the ONE statement left', async () => {
    const conn = fakeConn({ table: tableAs([AT]) });
    const r = await run(conn, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain(`Plan (1 statement):\n${M.ALTERS[1]};\n`);
    expect(r.out).not.toContain(M.ALTERS[0]);
    expect(r.out).toContain(`system_alerts: ${AT} in place; ${BY} absent — to add`);
    expect(writes(conn)).toEqual([]);
  });

  test('the next command names the schema it was run for', async () => {
    const r = await run(fakeConn(), false, { self: `${SELF} --database t2_test` });
    expect(r.line).toBe(`GO — CHECK passed, nothing written. Next: ${SELF} --database t2_test --apply (every tenant schema at once: ${RUNNER} --apply)`);
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('both absent: the TWO statements in order, verified, GO — and they are the only statements that write', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect([r.ok, r.added]).toEqual([true, [AT, BY]]);
    expect(r.line).toBe(`GO — migration applied. Next: the same on every other tenant schema (${RUNNER} --apply runs them all), then land + deploy the code (any commit regenerates ref/database.sql).`);
    expect(writes(conn)).toEqual(M.ALTERS.map(flat));
    expect(conn.table.columns.map((x) => x.name)).toEqual([...OLD, AT, BY]);
    expect(r.out).toContain(`✓ verified: ${AT} and ${BY} read back exactly as written`);
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const r = await run(conn, true);
    expect([r.ok, r.added, r.line]).toEqual([true, [], 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy the code.']);
    expect(writes(conn)).toEqual([]);
  });

  test('the second ALTER fails (a lock it would not wait for): NO-GO naming what stays, and a re-run adds ONLY the second', async () => {
    const conn = fakeConn({ failOn: { name: BY, err: Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) } });
    const r = await run(conn, true);
    expect([r.ok, r.added]).toEqual([false, [AT]]);
    expect(r.line).toBe(`NO-GO — could not add ${BY} to system_alerts: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER changes nothing; ${AT} was added before it and stays. Re-run ${SELF} (CHECK), then --apply: it adds only what is absent.`);
    expect(conn.table.columns.map((x) => x.name)).toEqual([...OLD, AT]);
    const again = fakeConn({ table: conn.table });
    const r2 = await run(again, true);
    expect([r2.ok, r2.added]).toEqual([true, [BY]]);
    expect(writes(again)).toEqual([flat(M.ALTERS[1])]);
    expect(again.table.columns.map((x) => x.name)).toEqual([...OLD, AT, BY]);
  });

  test('the first ALTER fails: NO-GO, nothing added, nothing after it sent', async () => {
    const conn = fakeConn({ failOn: { name: AT, err: Object.assign(new Error('ALGORITHM=INSTANT is not supported'), { code: 'ER_ALTER_OPERATION_NOT_SUPPORTED_REASON' }) } });
    const r = await run(conn, true);
    expect([r.ok, r.added]).toEqual([false, []]);
    expect(r.line).toBe(`NO-GO — could not add ${AT} to system_alerts: ER_ALTER_OPERATION_NOT_SUPPORTED_REASON ALGORITHM=INSTANT is not supported. A failed ALTER changes nothing. Re-run ${SELF} (CHECK), then --apply: it adds only what is absent.`);
    expect(writes(conn)).toEqual([flat(M.ALTERS[0])]);
    expect(conn.table.columns.map((x) => x.name)).toEqual(OLD);
  });

  const col = (t, name) => t.columns.find((c) => c.name === name);
  const OTHER_SHAPES = [
    ['the time as another type', [AT, BY], (t) => { col(t, AT).type = 'timestamp'; }, `system_alerts.${AT} is timestamp, expected datetime`],
    ['the id as another type', [AT, BY], (t) => { col(t, BY).type = 'varchar(100)'; }, `system_alerts.${BY} is varchar(100), expected int`],
    ['a column that refuses NULL', [AT, BY], (t) => { col(t, AT).nullable = 'NO'; }, `system_alerts.${AT} IS_NULLABLE NO, expected YES`],
    ['a column with a default', [AT, BY], (t) => { col(t, BY).dflt = '0'; }, `system_alerts.${BY} DEFAULT 0, expected NULL`],
    ['a column with another comment', [AT, BY], (t) => { col(t, AT).comment = 'sent'; }, `system_alerts.${AT} comment differs from the migration file`],
    ['the two in another place', [AT, BY], (t) => { t.columns.splice(3, 0, ...t.columns.splice(t.columns.length - 2, 2)); }, `system_alerts.${AT} is not directly after created_at`],
    ['the second before the first', [AT, BY], (t) => { t.columns.push(t.columns.splice(t.columns.length - 2, 1)[0]); }, `system_alerts.${BY} is not directly after ${AT}`],
    ['only the first, of another type', [AT], (t) => { col(t, AT).type = 'date'; }, `system_alerts.${AT} is date, expected datetime`],
    ['only the second, with another comment', [BY], (t) => { col(t, BY).comment = ''; }, `system_alerts.${BY} comment differs from the migration file`],
  ];
  test.each(OTHER_SHAPES)('a column that is there with another shape (%s): NO-GO before the first write — nothing altered', async (_n, have, change, problem) => {
    for (const apply of [false, true]) {
      const table = tableAs(have); change(table);
      const conn = fakeConn({ table });
      const r = await run(conn, apply);
      expect([r.ok, r.added, r.line]).toEqual([false, [], 'NO-GO — a column of this migration is there with another shape or place (above); this script alters nothing it does not know. Nothing was changed.']);
      expect(r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4))).toContain(problem);
      expect(writes(conn)).toEqual([]);
    }
  });

  test('int(11), as an older server spells int, is the same type', async () => {
    const table = tableAs([AT, BY]);
    col(table, BY).type = 'int(11)';
    expect((await run(fakeConn({ table }), true)).ok).toBe(true);
    expect(M.normType('INT(11)')).toBe('int');
    expect(M.normType('bigint(20)')).toBe('bigint(20)');
  });

  test('a result that does not read back as written: NO-GO, do not deploy', async () => {
    const conn = fakeConn({ mangle: (t) => { const c = col(t, BY); if (c) c.comment = 'another'; } });
    const r = await run(conn, true);
    expect([r.ok, r.added, r.line]).toEqual([false, [AT, BY], 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.']);
    expect(r.out).toContain(`✗ system_alerts.${BY} comment differs from the migration file`);
  });

  test.each([
    ['no system_alerts table', { table: null }, 'NO-GO — system_alerts is not a base table in this database: this is not a YisraCase schema. Nothing was changed.', null],
    ['a table without created_at', { table: { rowFormat: 'Dynamic', columns: tableAs().columns.filter((c) => c.name !== 'created_at') } }, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.', 'system_alerts.created_at is not there'],
    ['a compressed table', { table: { ...tableAs(), rowFormat: 'Compressed' } }, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.', 'system_alerts is ROW_FORMAT=Compressed'],
  ])('a base the script does not expect (%s): NO-GO, nothing sent', async (_n, over, line, problem) => {
    for (const apply of [false, true]) {
      const conn = fakeConn(over);
      const r = await run(conn, apply);
      expect([r.ok, r.line]).toEqual([false, line]);
      if (problem) expect(r.out).toContain(`✗ ${problem}`);
      expect(writes(conn)).toEqual([]);
    }
  });
});

describe('the command line', () => {
  test('the arguments: nothing, --apply, --database <schema> in either order; anything else is refused', () => {
    expect(M.parseArgs([])).toEqual({ apply: false, database: null });
    expect(M.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(M.parseArgs(['--database', 'x_test', '--apply'])).toEqual({ apply: true, database: 'x_test' });
    expect(M.parseArgs(['--apply', '--database', 'x_test'])).toEqual({ apply: true, database: 'x_test' });
    expect(M.parseArgs(['--database', 'a'.repeat(64)])).toEqual({ apply: false, database: 'a'.repeat(64) });
    for (const bad of [['--aply'], ['--apply', '--apply'], ['--database'], ['--database', 'a`b'], ['--database', 'a.b'], ['--database', ''], ['--database', 'x', '--database', 'y'], ['x_test'], ['--database', 'a b'], ['--database', 'a'.repeat(65)]]) {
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

describe('the per-tenant runner takes it (node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorMigrate.js)', () => {
  const R = require('../services/platform/migrateTenants');
  const src = fs.readFileSync(SCRIPT, 'utf8');

  test('it is one script directly in scripts/, under its own name, and none the runner refuses by name', () => {
    const got = R.resolveScript('scripts/systemAlertsSentToOperatorMigrate.js');
    expect(got.problem == null ? null : got.problem).toBeNull();
    expect(got.rel).toBe('scripts/systemAlertsSentToOperatorMigrate.js');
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
    expect(src.match(/require\('\.\/[^']+'\)/g)).toEqual(["require('./ensure-sql-proxy')"]);
  });
});
