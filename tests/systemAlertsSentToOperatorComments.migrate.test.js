// tests/systemAlertsSentToOperatorComments.migrate.test.js
//
// Tenancy E2 — scripts/systemAlertsSentToOperatorComments.js (the comments of
// system_alerts.sent_to_operator_at and sent_to_operator_by, rewritten for
// both ways an alert reaches the operator), against a model connection that
// answers by SQL text and throws on any statement it does not know.
//
// What a mock CAN show: the two statements the script would run, that CHECK
// sends none, that --apply sends only the statement of a column whose comment
// is still the first migration's (so a run that stopped after the first
// resumes with the second), that ANY difference from what the first migration
// left stops the run before the first write, that a second run sends nothing,
// that a server which changed more than the comment is caught, that the
// migration file holds the script's own statements, and that the per-tenant
// runner accepts the script. That MySQL 8.4 takes the statements with
// ALGORITHM=INSTANT and leaves type, nullability, default and place alone is
// the twin's: tests/systemAlertsSentToOperatorComments.mysql.test.js.
//
// Only `//` comments in this file.
// Run:  npx jest --runTestsByPath tests/systemAlertsSentToOperatorComments.migrate.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/systemAlertsSentToOperatorComments');
const FIRST = require('../scripts/systemAlertsSentToOperatorMigrate');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'systemAlertsSentToOperatorComments.js');
const RECORD = path.join(ROOT, 'ref', 'migrations', '2026-12-31_system_alerts_sent_to_operator_comments.sql');
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const OLD = ['id', 'source', 'kind', 'group_key', 'severity', 'title', 'message', 'context', 'ref_table', 'ref_id', 'dedup_key', 'digested_at', 'resolved_at', 'acked_at', 'acked_by', 'created_at'];
const [AT, BY] = ['sent_to_operator_at', 'sent_to_operator_by'];
// The table as information_schema reports it after the FIRST migration; `done` names the columns already carrying this one's comment.
function tableAs(done = []) {
  return {
    columns: [...OLD.map((name) => ({ name, type: 'datetime', nullable: 'YES', dflt: null, extra: '', comment: '' })),
      ...M.COLUMNS.map((c) => ({ name: c.name, type: c.type, nullable: 'YES', dflt: null, extra: '', comment: done.includes(c.name) ? c.comment : c.was }))],
  };
}

// A connection over one database. An ALTER of the script's own sets that column's comment and nothing else.
function fakeConn({ table = tableAs(), failOn = null, mangle = null } = {}) {
  const c = {
    table, sent: [],
    query: async (sql, params = []) => {
      const f = flat(sql);
      c.sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (f === "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'") {
        return [c.table && params[0] === 'system_alerts' ? [{ name: 'system_alerts' }] : []];
      }
      if (/^SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? ORDER BY ORDINAL_POSITION$/.test(f)) {
        return [c.table && params[0] === 'system_alerts' ? c.table.columns.map((x, i) => ({ ...x, pos: i + 1 })) : []];
      }
      if (/^ALTER TABLE /.test(f)) {
        const def = M.COLUMNS.find((d) => sql === M.ALTERS[M.COLUMNS.indexOf(d)]);
        if (!def) throw new Error('an ALTER that is not one of the script\'s two: ' + f.slice(0, 120));
        if (failOn && failOn.name === def.name) throw failOn.err;
        c.table.columns.find((x) => x.name === def.name).comment = def.comment;
        if (mangle) mangle(c.table, def);       // a server that took the ALTER and changed something else too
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
const shapes = (t) => t.columns.map((c, i) => [i + 1, c.name, c.type, c.nullable, c.dflt, c.extra]);
const SELF = 'node scripts/systemAlertsSentToOperatorComments.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorComments.js';
const NOT_AS_LEFT = 'NO-GO — a column is not as the first migration left it (above); this script alters nothing it does not know. Nothing was changed.';

describe('the two comments', () => {
  test('the statements: MODIFY COLUMN with the first migration\'s own definition, a new COMMENT, ALGORITHM=INSTANT — and nothing else', () => {
    expect(M.TABLE).toBe('system_alerts');
    expect(M.COLUMNS.map((c) => [c.name, c.type, c.after])).toEqual(FIRST.COLUMNS.map((c) => [c.name, c.type, c.after]));
    expect(M.ALTERS).toHaveLength(2);
    expect(M.ALTERS[0]).toMatch(/^ALTER TABLE system_alerts MODIFY COLUMN sent_to_operator_at datetime DEFAULT NULL COMMENT '.*', ALGORITHM=INSTANT$/);
    expect(M.ALTERS[1]).toMatch(/^ALTER TABLE system_alerts MODIFY COLUMN sent_to_operator_by int DEFAULT NULL COMMENT '.*', ALGORITHM=INSTANT$/);
    // the definition restated is the one the first migration's ADD COLUMN wrote
    M.COLUMNS.forEach((c, i) => {
      const firstDef = /^ALTER TABLE system_alerts ADD COLUMN (\w+ \w+ DEFAULT NULL) COMMENT /.exec(FIRST.ALTERS[i])[1];
      expect(/^ALTER TABLE system_alerts MODIFY COLUMN (\w+ \w+ DEFAULT NULL) COMMENT /.exec(M.ALTERS[i])[1]).toBe(firstDef);
    });
    // outside the comment's own text: no place, no key, no second clause
    for (const sql of M.ALTERS) expect(sql.replace(/ COMMENT '.*', ALGORITHM/, ', ALGORITHM')).not.toMatch(/NOT NULL|AFTER|FIRST|INDEX|KEY|REFERENCES|CHECK|;|,.*,/);
    for (const c of M.COLUMNS) expect([c.name, c.comment.length > 20, c.comment.length <= 1024, c.comment !== c.was]).toEqual([c.name, true, true, true]);   // 1024: MySQL's column-comment limit
  });

  test('the comment it replaces is the first migration\'s own, byte for byte (a frozen copy: the first script is not loaded by this one)', () => {
    expect(M.COLUMNS.map((c) => [c.name, c.was])).toEqual(FIRST.COLUMNS.map((c) => [c.name, c.comment]));
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/require\(['"]\.\/systemAlertsSentToOperatorMigrate/);
  });

  test('the new comments say both kinds of send, as the code writes them', () => {
    const of = (name) => M.COLUMNS.find((c) => c.name === name).comment;
    expect(of(AT)).toContain('Two ways, told apart by sent_to_operator_by');
    expect(of(AT)).toContain('a superuser of this firm sent it, by their own act on the System Alerts page (POST /admin/system-alerts/:id/send-to-operator)');
    expect(of(AT)).toContain('the alert sweep sent it automatically, because this firm\'s setting alert_auto_send_to_operator is on (error and critical alerts only)');
    expect(of(AT)).toContain('an alert is sent at most once, by either way');
    expect(of(AT)).toContain('NULL: never sent');
    expect(of(BY)).toContain('A superuser\'s own act: their users.user, the signed-in caller\'s own id, never a value from a request');
    expect(of(BY)).toContain('The automatic sweep (the firm\'s setting alert_auto_send_to_operator is on): NULL, with sent_to_operator_at set');
    expect(of(BY)).toContain('No foreign key');
    // the code: a person's send binds the caller's id; the sweep's stamp writes the time and never a person
    const strip = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const route = flat(strip('routes/admin.systemAlerts.js'));
    expect(route).toContain('UPDATE system_alerts SET sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = ? WHERE id = ? AND sent_to_operator_at IS NULL');
    const sweep = flat(strip('lib/alerting.js'));
    const stamps = sweep.match(/UPDATE system_alerts SET sent_to_operator_[^`]*/g);
    expect(stamps.length).toBeGreaterThan(0);
    for (const s of stamps) expect(s).not.toMatch(/sent_to_operator_by = \?/);
    expect(stamps.some((s) => /SET sent_to_operator_at = UTC_TIMESTAMP\(\)/.test(s))).toBe(true);
    expect(sweep).toContain("const AUTO_SEND_KEY = 'alert_auto_send_to_operator';");
    expect(sweep).toContain("a.severity IN ('error', 'critical')");
  });

  test('ref/migrations/2026-12-31_system_alerts_sent_to_operator_comments.sql holds the script\'s own statements, byte for byte, and nothing else that runs', () => {
    const sql = fs.readFileSync(RECORD, 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql).toBe(M.ALTERS.map((s) => `${s};\n`).join(''));
  });

  test('ref/database.sql holds each column with one of the two comments: the first migration\'s until this has run and a commit regenerated the dump, this one\'s after', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    for (const c of M.COLUMNS) {
      const line = dump.split('\n').find((l) => l.startsWith(`  \`${c.name}\` `));
      const q = (s) => `'${s.replace(/'/g, "''")}'`;
      expect([`  \`${c.name}\` ${c.type} DEFAULT NULL COMMENT ${q(c.was)}`, `  \`${c.name}\` ${c.type} DEFAULT NULL COMMENT ${q(c.comment)}`]).toContain(line.replace(/,$/, ''));
    }
  });

  test('the script asks about DATABASE() and qualifies no table with a schema name; ALTER … MODIFY COLUMN is its only statement that writes', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/TABLE_SCHEMA = DATABASE\(\)/g).length).toBe(2);
    expect(src).not.toMatch(/TABLE_SCHEMA\s*=\s*['"?]/);
    expect(src).not.toMatch(/`[A-Za-z0-9_]+`\.`?system_alerts/);
    const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/\b(DROP|DELETE|UPDATE|INSERT|ADD COLUMN|CHANGE|RENAME)\b/);
    expect(code.match(/\bALTER TABLE\b/g)).toHaveLength(1);
    expect(code.match(/\bMODIFY COLUMN\b/g)).toHaveLength(1);
  });
});

describe('CHECK (no --apply)', () => {
  test('both still the first migration\'s: the plan is the two statements, GO, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.changed, r.line]).toEqual([true, [], `GO — CHECK passed, nothing written. Next: ${SELF} --apply (every tenant schema at once: ${RUNNER} --apply)`]);
    expect(r.out).toContain(`Plan (2 statements):\n${M.ALTERS[0]};\n${M.ALTERS[1]};\n`);
    expect(r.out).toContain(`system_alerts: ${AT} has the first migration's comment — to rewrite; ${BY} has the first migration's comment — to rewrite`);
    expect(writes(conn)).toEqual([]);
    expect(conn.table.columns.map((x) => x.comment)).toEqual(tableAs().columns.map((x) => x.comment));
  });

  test('both already rewritten: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn({ table: tableAs([AT, BY]) });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — the two comments are in place; nothing to apply. Nothing depends on them: no deploy waits for this.']);
    expect(r.out).not.toContain('Plan');
    expect(writes(conn)).toEqual([]);
  });

  test('the first rewritten, the second not (a run that stopped): the plan is the ONE statement left', async () => {
    const conn = fakeConn({ table: tableAs([AT]) });
    const r = await run(conn, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain(`Plan (1 statement):\n${M.ALTERS[1]};\n`);
    expect(r.out).not.toContain(M.ALTERS[0]);
    expect(r.out).toContain(`system_alerts: ${AT} already rewritten; ${BY} has the first migration's comment — to rewrite`);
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

  test('the TWO statements in order, verified, GO — they are the only statements that write, and nothing but the two comments changed', async () => {
    const conn = fakeConn();
    const before = shapes(conn.table);
    const r = await run(conn, true);
    expect([r.ok, r.changed]).toEqual([true, [AT, BY]]);
    expect(r.line).toBe(`GO — comments rewritten. Next: the same on every other tenant schema (${RUNNER} --apply runs them all). Nothing depends on them: no deploy waits for this (any commit regenerates ref/database.sql).`);
    expect(writes(conn)).toEqual(M.ALTERS.map(flat));
    expect(shapes(conn.table)).toEqual(before);
    expect(conn.table.columns.slice(-2).map((x) => x.comment)).toEqual(M.COLUMNS.map((c) => c.comment));
    expect(conn.table.columns.slice(0, -2).map((x) => x.comment)).toEqual(OLD.map(() => ''));
    expect(r.out).toContain('✓ verified: both comments read back exactly as written; every column of system_alerts (18) has the place, type, nullability, default and EXTRA it had before');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const r = await run(conn, true);
    expect([r.ok, r.changed, r.line]).toEqual([true, [], 'GO — the two comments are in place; nothing to apply. Nothing depends on them: no deploy waits for this.']);
    expect(writes(conn)).toEqual([]);
  });

  test('the second ALTER fails (a lock it would not wait for): NO-GO naming what stays, and a re-run rewrites ONLY the second', async () => {
    const conn = fakeConn({ failOn: { name: BY, err: Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) } });
    const r = await run(conn, true);
    expect([r.ok, r.changed]).toEqual([false, [AT]]);
    expect(r.line).toBe(`NO-GO — could not rewrite the comment of ${BY}: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER changes nothing; the comment of ${AT} was rewritten before it and stays. Re-run ${SELF} (CHECK), then --apply: it rewrites only what is still the old comment.`);
    const again = fakeConn({ table: conn.table });
    const r2 = await run(again, true);
    expect([r2.ok, r2.changed]).toEqual([true, [BY]]);
    expect(writes(again)).toEqual([flat(M.ALTERS[1])]);
  });

  test('the first ALTER fails (the server cannot do it instantly): NO-GO, nothing changed, nothing after it sent', async () => {
    const conn = fakeConn({ failOn: { name: AT, err: Object.assign(new Error('ALGORITHM=INSTANT is not supported'), { code: 'ER_ALTER_OPERATION_NOT_SUPPORTED_REASON' }) } });
    const r = await run(conn, true);
    expect([r.ok, r.changed]).toEqual([false, []]);
    expect(r.line).toBe(`NO-GO — could not rewrite the comment of ${AT}: ER_ALTER_OPERATION_NOT_SUPPORTED_REASON ALGORITHM=INSTANT is not supported. A failed ALTER changes nothing. Re-run ${SELF} (CHECK), then --apply: it rewrites only what is still the old comment.`);
    expect(writes(conn)).toEqual([flat(M.ALTERS[0])]);
    expect(conn.table.columns.map((x) => x.comment)).toEqual(tableAs().columns.map((x) => x.comment));
  });

  const col = (t, name) => t.columns.find((c) => c.name === name);
  const DIFFERENCES = [
    ['the time as another type', (t) => { col(t, AT).type = 'timestamp'; }, `system_alerts.${AT} is timestamp, expected datetime`],
    ['the time with a precision', (t) => { col(t, AT).type = 'datetime(3)'; }, `system_alerts.${AT} is datetime(3), expected datetime`],
    ['the id as another type', (t) => { col(t, BY).type = 'bigint'; }, `system_alerts.${BY} is bigint, expected int`],
    ['the id unsigned', (t) => { col(t, BY).type = 'int unsigned'; }, `system_alerts.${BY} is int unsigned, expected int`],
    ['a column that refuses NULL', (t) => { col(t, AT).nullable = 'NO'; }, `system_alerts.${AT} IS_NULLABLE NO, expected YES`],
    ['a column with a default', (t) => { col(t, BY).dflt = '0'; }, `system_alerts.${BY} DEFAULT 0, expected NULL`],
    ['a time that updates itself', (t) => { col(t, AT).extra = 'on update CURRENT_TIMESTAMP'; }, `system_alerts.${AT} EXTRA on update CURRENT_TIMESTAMP, expected none`],
    ['a generated id', (t) => { col(t, BY).extra = 'VIRTUAL GENERATED'; }, `system_alerts.${BY} EXTRA VIRTUAL GENERATED, expected none`],
    ['a comment nobody wrote here', (t) => { col(t, AT).comment = 'sent'; }, `system_alerts.${AT} has a comment that is neither the first migration's nor this one's`],
    ['no comment at all', (t) => { col(t, BY).comment = ''; }, `system_alerts.${BY} has a comment that is neither the first migration's nor this one's`],
    ['the two in another place', (t) => { t.columns.splice(3, 0, ...t.columns.splice(t.columns.length - 2, 2)); }, `system_alerts.${AT} is not directly after created_at`],
    ['the second before the first', (t) => { t.columns.push(t.columns.splice(t.columns.length - 2, 1)[0]); }, `system_alerts.${BY} is not directly after ${AT}`],
    ['a column between the two', (t) => { t.columns.splice(t.columns.length - 1, 0, { name: 'extra_col', type: 'int', nullable: 'YES', dflt: null, extra: '', comment: '' }); }, `system_alerts.${BY} is not directly after ${AT}`],
    ['the column they were put after absent', (t) => { t.columns.splice(t.columns.findIndex((c) => c.name === 'created_at'), 1); }, `system_alerts.${AT} is not directly after created_at`],
    ['the first absent', (t) => { t.columns.splice(t.columns.length - 2, 1); }, `system_alerts.${AT} is not there — the first migration (scripts/systemAlertsSentToOperatorMigrate.js) has not run here`],
    ['the second absent', (t) => { t.columns.pop(); }, `system_alerts.${BY} is not there — the first migration (scripts/systemAlertsSentToOperatorMigrate.js) has not run here`],
  ];
  test.each(DIFFERENCES)('any difference from what the first migration left (%s): NO-GO before the first write — nothing altered', async (_n, change, problem) => {
    for (const done of [[], [AT, BY]]) {
      for (const apply of [false, true]) {
        const table = tableAs(done); change(table);
        const conn = fakeConn({ table });
        const r = await run(conn, apply);
        expect([r.ok, r.changed, r.line]).toEqual([false, [], NOT_AS_LEFT]);
        expect(r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4))).toContain(problem);
        expect(writes(conn)).toEqual([]);
      }
    }
  });

  test('int(11), as an older server spells int, is the same type', async () => {
    const table = tableAs();
    col(table, BY).type = 'int(11)';
    expect((await run(fakeConn({ table }), true)).ok).toBe(true);
    expect(M.normType('INT(11)')).toBe('int');
    expect(M.normType('bigint(20)')).toBe('bigint(20)');
  });

  const MANGLES = [
    ['stored another comment', (t, def) => { if (def.name === BY) col(t, BY).comment = 'another'; }, `system_alerts.${BY} has a comment that is neither the first migration's nor this one's`],
    ['kept the old comment', (t, def) => { if (def.name === AT) col(t, AT).comment = def.was; }, `system_alerts.${AT} still has the first migration's comment`],
    ['made the column NOT NULL', (t, def) => { if (def.name === BY) col(t, BY).nullable = 'NO'; }, `system_alerts.${BY} IS_NULLABLE NO, expected YES`],
    ['changed ANOTHER column\'s type', (t, def) => { if (def.name === BY) col(t, 'title').type = 'text'; }, 'a column changed in more than its comment: was 6 | title | datetime | YES | NULL |  — is 6 | title | text | YES | NULL | '],
    ['gave another column a default', (t, def) => { if (def.name === AT) col(t, 'kind').dflt = 'x'; }, "a column changed in more than its comment: was 3 | kind | datetime | YES | NULL |  — is 3 | kind | datetime | YES | 'x' | "],
    ['added a column at the end', (t, def) => { if (def.name === BY) t.columns.push({ name: 'new_col', type: 'int', nullable: 'YES', dflt: null, extra: '', comment: '' }); }, 'a column changed in more than its comment: was (no column) — is 19 | new_col | int | YES | NULL | '],
    ['dropped another column', (t, def) => { if (def.name === BY) t.columns.splice(1, 1); }, 'a column changed in more than its comment: was 2 | source | datetime | YES | NULL |  — is 2 | kind | datetime | YES | NULL | '],
  ];
  test.each(MANGLES)('a server that took the ALTER and %s: NO-GO, the result does not verify', async (_n, mangle, problem) => {
    const conn = fakeConn({ mangle });
    const r = await run(conn, true);
    expect([r.ok, r.line]).toEqual([false, 'NO-GO — the result does not verify (above). Paste this output to Claude.']);
    expect(r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4))).toContain(problem);
  });

  test('no system_alerts table: NO-GO, nothing sent', async () => {
    for (const apply of [false, true]) {
      const conn = fakeConn({ table: null });
      const r = await run(conn, apply);
      expect([r.ok, r.line]).toEqual([false, 'NO-GO — system_alerts is not a base table in this database: this is not a YisraCase schema. Nothing was changed.']);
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
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const cli = src.slice(src.indexOf('if (require.main === module)'));
    expect(cli.indexOf('process.exit(1)')).toBeGreaterThan(0);
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('dotenv')"));
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('mysql2')"));
  });
});

describe('the per-tenant runner takes it (node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorComments.js)', () => {
  const R = require('../services/platform/migrateTenants');
  const src = fs.readFileSync(SCRIPT, 'utf8');

  test('it is one script directly in scripts/, under its own name, and none the runner refuses by name', () => {
    const got = R.resolveScript('scripts/systemAlertsSentToOperatorComments.js');
    expect(got.problem == null ? null : got.problem).toBeNull();
    expect(got.rel).toBe('scripts/systemAlertsSentToOperatorComments.js');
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
