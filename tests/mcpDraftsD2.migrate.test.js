// tests/mcpDraftsD2.migrate.test.js
//
// Message drafts D2 — scripts/mcpDraftsD2Migrate.js (one nullable column,
// mcp_drafts.send_started_at), against a scripted connection.
//
// What a mock CAN show: the one statement the script would run, that CHECK
// sends none, that --apply sends it only to the table exactly as
// scripts/mcpDraftsD1Migrate.js creates it, that a table of any other shape
// (or no table) stops the run before the first write, that a second run sends
// nothing, that the migration file holds the script's own statement, and that
// the per-tenant runner accepts the script. That MySQL 8.4 takes the statement
// with ALGORITHM=INSTANT and reads the table back as the script expects is the
// twin's: tests/mcpDraftView.mysql.test.js builds its table with this
// statement and reads it back through the script's own state().
//
// Nothing here says whether ref/database.sql holds the column: it does only
// once the migration has run and a commit has regenerated the dump.
//
// Run:  npx jest --runTestsByPath tests/mcpDraftsD2.migrate.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/mcpDraftsD2Migrate');
const D1 = require('../scripts/mcpDraftsD1Migrate');

const GC = 'utf8mb4_general_ci';
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'mcpDraftsD2Migrate.js');
const RECORD = path.join(ROOT, 'ref', 'migrations', '2026-12-30_mcp_drafts_d2_send_started.sql');
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// The table as information_schema reports it: as D1 creates it (d2 false) or with the two columns (d2 true).
function tableAs(d2) {
  return {
    table: { coll: GC, comment: D1.SHAPE.comment, engine: 'InnoDB', rowFormat: 'Dynamic' },
    columns: (d2 ? D1.SHAPE_D2 : D1.SHAPE).columns.map((c) => ({ ...c })),
    indexes: Object.entries(D1.INDEXES).flatMap(([name, i]) => i.cols.map((col, n) => ({ name, col, seq: n + 1, nonUnique: i.unique ? 0 : 1 }))),
    fks: Object.entries(D1.FKS).map(([name, f]) => ({ name, ...f })),
    checks: Object.entries(D1.CHECKS).map(([name, c]) => ({ name, clause: c.reads.replace(/'([a-z]+)'/g, "_utf8mb4\\'$1\\'"), enforced: 'YES' })),
    triggers: [],
  };
}

// A connection over one database. The ALTER puts the two columns where the statement says, as the statement defines them.
function fakeConn({ table = tableAs(false), failAlter = null, mangle = null } = {}) {
  const c = {
    table, sent: [],
    query: async (sql, params = []) => {
      const f = flat(sql);
      c.sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/^SELECT ROW_FORMAT AS rowFormat FROM information_schema\.TABLES WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? AND TABLE_TYPE = 'BASE TABLE'$/.test(f)) return [c.table && params[0] === 'mcp_drafts' ? [{ rowFormat: c.table.table.rowFormat }] : []];
      if (/^SELECT COLUMN_NAME AS name FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? AND COLUMN_NAME IN \(\?\)$/.test(f)) return [c.table ? c.table.columns.filter((x) => params[0] === 'mcp_drafts' && params[1].includes(x.name)).map((x) => ({ name: x.name })) : []];
      if (/FROM information_schema\.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE\(\) AND EVENT_OBJECT_TABLE = \?$/.test(f)) return [c.table ? c.table.triggers : []];
      if (/FROM information_schema\.TABLES WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \?$/.test(f)) return [c.table && params[0] === 'mcp_drafts' ? [c.table.table] : []];
      if (/FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? ORDER BY ORDINAL_POSITION$/.test(f)) return [c.table ? c.table.columns : []];
      if (/FROM information_schema\.STATISTICS/.test(f)) return [c.table ? c.table.indexes : []];
      if (/FROM information_schema\.KEY_COLUMN_USAGE/.test(f)) return [c.table ? c.table.fks : []];
      if (/FROM information_schema\.TABLE_CONSTRAINTS t JOIN information_schema\.CHECK_CONSTRAINTS c/.test(f)) return [c.table ? c.table.checks : []];
      if (/^ALTER TABLE /.test(f)) {
        if (failAlter) throw failAlter;
        expect(sql).toBe(M.ALTER_SQL);
        const at = c.table.columns.findIndex((x) => x.name === 'created_at');
        c.table.columns.splice(at + 1, 0, ...['send_started_at', 'send_starts'].map((n) => ({ ...D1.SHAPE_D2.columns.find((x) => x.name === n) })));
        if (mangle) mangle(c.table);           // a server that took the ALTER and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + f.slice(0, 160));
    },
  };
  return c;
}
const run = async (conn, apply, extra = {}) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(String(l)), ...extra }); return { ...r, out: out.join('\n') }; };
const writes = (conn) => conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));
const SELF = 'node scripts/mcpDraftsD2Migrate.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/mcpDraftsD2Migrate.js';

describe('the statement', () => {
  test('ONE statement adds both: the time, nullable, after created_at; the count, NOT NULL DEFAULT 0, after it; each with its comment; instantly or not at all', () => {
    expect(M.ALTER_SQL).toBe(
      "ALTER TABLE mcp_drafts ADD COLUMN send_started_at datetime DEFAULT NULL COMMENT '" + D1.SEND_STARTED.comment.replace(/'/g, "''") + "' AFTER created_at, "
      + "ADD COLUMN send_starts smallint unsigned NOT NULL DEFAULT 0 COMMENT '" + D1.SEND_STARTS.comment.replace(/'/g, "''") + "' AFTER send_started_at, ALGORITHM=INSTANT");
    expect(M.ALTER_SQL).not.toMatch(/DROP|MODIFY|CHANGE|INDEX|KEY|;/);
    expect(M.ALTER_SQL.match(/ADD COLUMN/g)).toHaveLength(2);
    expect(M.ALTER_SQL.match(/NOT NULL/g)).toHaveLength(1);
    expect(M.ALTER_SQL).not.toMatch(/`/);                       // a bare table name: the schema is the connection's
    expect([M.TABLE, M.COLUMNS]).toEqual([D1.TABLE, [D1.SEND_STARTED, D1.SEND_STARTS]]);
    expect(D1.D2_COLUMNS).toEqual([D1.SEND_STARTED, D1.SEND_STARTS]);
    // the comments say what the page holds the columns to, and an apostrophe in one is doubled in the statement
    expect(D1.SEND_STARTED.comment).toContain("the owner's own page");
    expect(M.ALTER_SQL).toContain("the owner''s own page");
    expect(D1.SEND_STARTED.comment).toContain('when the FIRST send was started');
    expect(D1.SEND_STARTED.comment).toContain('just before it calls the send route (UTC)');
    expect(D1.SEND_STARTED.comment).toContain('sent_at is the record that it did');
    expect(D1.SEND_STARTS.comment).toContain('only ever raised');
    expect(D1.SEND_STARTS.comment).toContain('the route refuses at ' + require('../services/mcpDrafts').SEND_STARTS_MAX);
    // the limit fits the column with room to spare, so the count can never overflow it
    expect(require('../services/mcpDrafts').SEND_STARTS_MAX).toBeLessThan(65535);
  });

  test('ref/migrations/2026-12-30_mcp_drafts_d2_send_started.sql holds the script\'s own statement, byte for byte, and nothing else that runs', () => {
    const sql = fs.readFileSync(RECORD, 'utf8').split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql).toBe(M.ALTER_SQL + ';\n');
  });

  test('the script asks about DATABASE() and qualifies no table with a schema name; it holds no other statement that writes', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/_SCHEMA = DATABASE\(\)/g).length).toBe(3);
    expect(src).not.toMatch(/TABLE_SCHEMA\s*=\s*['"?]/);
    const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code.match(/\b(ALTER TABLE|CREATE|DROP|UPDATE|DELETE|INSERT|RENAME|TRUNCATE)\b/g)).toEqual(['ALTER TABLE']);
  });
});

describe('CHECK (no --apply)', () => {
  test('the table as D1 creates it: the plan is printed, GO, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, false, `GO — CHECK passed, nothing written. Next: ${SELF} --apply (every tenant schema at once: ${RUNNER} --apply)`]);
    expect(r.out).toContain(`Plan (1 statement):\n${M.ALTER_SQL};\n`);
    expect(r.out).toContain('send_started_at and send_starts: absent — to add');
    expect(writes(conn)).toEqual([]);
    expect(conn.table.columns.map((c) => c.name)).toEqual(D1.COLUMNS.map((c) => c.name));
  });

  test('both columns already there and the table as expected: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn({ table: tableAs(true) });
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, false, 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy message drafts D2.']);
    expect(r.out).not.toContain('Plan');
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
    expect(conn.sent.findIndex((s) => /^ALTER/.test(s))).toBeGreaterThan(1);
  });

  test('the ONE ALTER, verified, GO — and it is the only statement that writes', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect([r.ok, r.added]).toEqual([true, true]);
    expect(r.line).toBe(`GO — migration applied. Next: the same on every other tenant schema (${RUNNER} --apply runs them all), then land + deploy message drafts D2 (any commit regenerates ref/database.sql).`);
    expect(writes(conn)).toEqual([flat(M.ALTER_SQL)]);
    expect(r.out).toContain('✓ verified: mcp_drafts reads back exactly as expected with the two columns');
    expect(conn.table.columns.map((c) => c.name)).toEqual(D1.COLUMNS_D2.map((c) => c.name));
    // and the script that made the table calls the result its own
    expect((await D1.draftsState({ query: conn.query })).d2).toBe(true);
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const r = await run(conn, true);
    expect([r.ok, r.added, r.line]).toEqual([true, false, 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy message drafts D2.']);
    expect(writes(conn)).toEqual([]);
  });

  test('no table: NO-GO naming the script that makes it; nothing sent', async () => {
    for (const apply of [false, true]) {
      const conn = fakeConn({ table: null });
      const r = await run(conn, apply);
      expect([r.ok, r.added, r.line]).toEqual([false, false, `NO-GO — mcp_drafts is not there. Its own migration comes first: node scripts/mcpDraftsD1Migrate.js (CHECK, then --apply), then ${SELF}. Nothing was changed.`]);
      expect(writes(conn)).toEqual([]);
    }
  });

  test('the ALTER fails (a metadata lock it would not wait for; a server that cannot do it instantly): NO-GO, nothing added, and a re-run does it', async () => {
    for (const err of [
      Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }),
      Object.assign(new Error('ALGORITHM=INSTANT is not supported for this operation'), { code: 'ER_ALTER_OPERATION_NOT_SUPPORTED' }),
    ]) {
      const conn = fakeConn({ failAlter: err });
      const r = await run(conn, true);
      expect([r.ok, r.added]).toEqual([false, false]);
      expect(r.line).toBe(`NO-GO — could not add send_started_at and send_starts to mcp_drafts: ${err.code} ${err.message}. A failed ALTER changes nothing. Re-run ${SELF} (CHECK), then --apply.`);
      expect(conn.table.columns.map((c) => c.name)).toEqual(D1.COLUMNS.map((c) => c.name));
    }
    expect((await run(fakeConn(), true)).ok).toBe(true);
  });

  const OTHER = [
    ['D1 shape, a column of another type', false, (t) => { t.columns.find((c) => c.name === 'user_id').type = 'int'; }, 'mcp_drafts.user_id is int, expected tinyint'],
    ['D1 shape, a column too many', false, (t) => { t.columns.push({ name: 'extra', type: 'int', nullable: 'YES', dflt: null, coll: null, extra: '', comment: '' }); }, /^mcp_drafts columns are \(/],
    ['D1 shape, a key too many', false, (t) => { t.indexes.push({ name: 'idx_x', col: 'channel', seq: 1, nonUnique: 1 }); }, 'mcp_drafts: unexpected index idx_x'],
    ['D1 shape, a CHECK missing', false, (t) => { t.checks = t.checks.filter((c) => c.name !== 'ck_mcp_drafts_one_end'); }, 'mcp_drafts: the CHECK constraint ck_mcp_drafts_one_end is missing'],
    ['the column there, of another type', true, (t) => { t.columns.find((c) => c.name === 'send_started_at').type = 'timestamp'; }, 'mcp_drafts.send_started_at is timestamp, expected datetime'],
    ['the column there, refusing NULL', true, (t) => { t.columns.find((c) => c.name === 'send_started_at').nullable = 'NO'; }, 'mcp_drafts.send_started_at IS_NULLABLE NO, expected YES'],
    ['the column there, with a default', true, (t) => { t.columns.find((c) => c.name === 'send_started_at').dflt = 'CURRENT_TIMESTAMP'; }, 'mcp_drafts.send_started_at DEFAULT CURRENT_TIMESTAMP, expected null'],
    ['the column there, with another comment', true, (t) => { t.columns.find((c) => c.name === 'send_started_at').comment = 'x'; }, 'mcp_drafts.send_started_at comment differs from the migration file'],
    ['the column there, in another place', true, (t) => { const i = t.columns.findIndex((c) => c.name === 'send_started_at'); const [c] = t.columns.splice(i, 1); t.columns.push(c); }, /^mcp_drafts columns are \(.*provider_message_id, send_started_at\), expected \(.*created_at, send_started_at, send_starts, sent_at/],
    ['the count there, of another type', true, (t) => { t.columns.find((c) => c.name === 'send_starts').type = 'int unsigned'; }, 'mcp_drafts.send_starts is int unsigned, expected smallint unsigned'],
    ['the count there, taking NULL', true, (t) => { t.columns.find((c) => c.name === 'send_starts').nullable = 'YES'; }, 'mcp_drafts.send_starts IS_NULLABLE YES, expected NO'],
    ['the count there, with another default', true, (t) => { t.columns.find((c) => c.name === 'send_starts').dflt = '1'; }, 'mcp_drafts.send_starts DEFAULT 1, expected 0'],
    ['the time without the count', true, (t) => { t.columns = t.columns.filter((c) => c.name !== 'send_starts'); }, /^mcp_drafts columns are \(.*created_at, send_started_at, sent_at.*\), expected \(.*created_at, send_started_at, send_starts, sent_at/],
    ['the count without the time', true, (t) => { t.columns = t.columns.filter((c) => c.name !== 'send_started_at'); }, /^mcp_drafts columns are \(.*created_at, send_starts, sent_at.*\), expected \(.*created_at, send_started_at, send_starts, sent_at/],
    ['the two in the other order', true, (t) => { const i = t.columns.findIndex((c) => c.name === 'send_started_at'); const [c] = t.columns.splice(i, 1); t.columns.splice(i + 1, 0, c); }, /^mcp_drafts columns are \(.*created_at, send_starts, send_started_at, sent_at/],
    ['the column there, and a CHECK not enforced', true, (t) => { t.checks.find((c) => c.name === 'ck_mcp_drafts_channel').enforced = 'NO'; }, 'mcp_drafts: the CHECK constraint ck_mcp_drafts_channel is NOT ENFORCED'],
  ];
  test.each(OTHER)('a table of another shape (%s): NO-GO before the first write — nothing altered', async (_n, d2, change, problem) => {
    for (const apply of [false, true]) {
      const table = tableAs(d2); change(table);
      const conn = fakeConn({ table });
      const r = await run(conn, apply);
      expect([r.ok, r.added, r.line]).toEqual([false, false, 'NO-GO — mcp_drafts is neither as scripts/mcpDraftsD1Migrate.js creates it nor that with send_started_at and send_starts after created_at (above); this script alters nothing it does not know. Nothing was changed.']);
      const said = r.out.split('\n').filter((l) => l.startsWith('  ✗ ')).map((l) => l.slice(4));
      expect([said, said.some((l) => (typeof problem === 'string' ? l === problem : problem.test(l)))]).toEqual([said, true]);
      expect(writes(conn)).toEqual([]);
    }
  });

  test.each([
    ['a compressed table', (t) => { t.table.rowFormat = 'Compressed'; }, 'mcp_drafts is ROW_FORMAT=Compressed — an instant ADD COLUMN is refused there'],
    ['a trigger on the table', (t) => { t.triggers = [{ name: 'trg_x' }]; }, 'mcp_drafts has 1 trigger(s) (trg_x) — it had none when this script was written; read them before adding a column'],
  ])('a base the script does not expect (%s): NO-GO, nothing sent', async (_n, change, problem) => {
    for (const apply of [false, true]) {
      const table = tableAs(false); change(table);
      const conn = fakeConn({ table });
      const r = await run(conn, apply);
      expect([r.ok, r.line]).toEqual([false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
      expect(r.out).toContain(`  ✗ ${problem}`);
      expect(writes(conn)).toEqual([]);
    }
  });

  test.each([
    ['the column stored with another comment', (t) => { t.columns.find((c) => c.name === 'send_started_at').comment = ''; }],
    ['the column stored in another place', (t) => { const i = t.columns.findIndex((c) => c.name === 'send_started_at'); const [c] = t.columns.splice(i, 1); t.columns.unshift(c); }],
    ['the count stored taking NULL', (t) => { t.columns.find((c) => c.name === 'send_starts').nullable = 'YES'; }],
    ['only one of the two stored', (t) => { t.columns = t.columns.filter((c) => c.name !== 'send_starts'); }],
    ['a CHECK gone', (t) => { t.checks.pop(); }],
  ])('a result that does not read back as expected (%s): NO-GO, do not deploy', async (_n, mangle) => {
    const conn = fakeConn({ mangle });
    const r = await run(conn, true);
    expect([r.ok, r.added, r.line]).toEqual([false, true, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.']);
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
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const cli = src.slice(src.indexOf('if (require.main === module)'));
    expect(cli.indexOf('process.exit(1)')).toBeGreaterThan(0);
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('dotenv')"));
    expect(cli.indexOf('process.exit(1)')).toBeLessThan(cli.indexOf("require('mysql2')"));
  });
});

describe('the per-tenant runner takes it (node scripts/tenants.js migrate scripts/mcpDraftsD2Migrate.js)', () => {
  const R = require('../services/platform/migrateTenants');
  const src = fs.readFileSync(SCRIPT, 'utf8');

  test('it is one script directly in scripts/, under its own name, and none the runner refuses by name', () => {
    const got = R.resolveScript('scripts/mcpDraftsD2Migrate.js');
    expect(got.problem == null ? null : got.problem).toBeNull();
    expect(got.rel).toBe('scripts/mcpDraftsD2Migrate.js');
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

  test('it loads no app module: two scripts\' read-back helpers and the proxy starter, which load none either', () => {
    expect(R.usesAppModules(src)).toBe(false);
    expect(src).not.toMatch(/require\(['"]\.\.\/(lib|services|routes|startup)\//);
    expect(src.match(/require\('\.\/[^']+'\)/g)).toEqual(["require('./mcpOauthP1a1Migrate')", "require('./mcpDraftsD1Migrate')", "require('./ensure-sql-proxy')"]);
    for (const f of ['mcpOauthP1a1Migrate.js', 'mcpDraftsD1Migrate.js']) expect(R.usesAppModules(fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'))).toBe(false);
  });
});
