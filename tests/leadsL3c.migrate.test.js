/**
 * Leads L3c — scripts/leadsL3cMigrate.js, against a scripted connection.
 *
 * What a mock CAN show: the statement the script would run, that CHECK sends
 * no ALTER, that --apply adds the column only when it is absent, that a column
 * of another shape or a base the script does not expect stops the run before
 * the first write, that the comment names the keys the code stores, that the
 * migration file holds the script's own statement, and that the per-tenant
 * runner (services/platform/migrateTenants.js) accepts the script. That MySQL
 * accepts the statement — json, ALGORITHM=INSTANT on a table with a stored
 * generated column — and reads it back as written is the twin's:
 * tests/leadsL3c.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL3c.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/leadsL3cMigrate');

const GC = 'utf8mb4_general_ci';
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'leadsL3cMigrate.js');
const C = M.COLUMNS[0];
const KEY = 'appts.appt_attribution';
const TABLES = { appts: { coll: GC, engine: 'InnoDB', rowFormat: 'Dynamic', n: 2376, bytes: 491520 } };
const VISIT_APPT = { 'page_visits.appt_id': { type: 'int' } };

/** A connection over a set of present columns; the ALTER adds its column exactly as the script wrote it. */
function fakeConn({ present = {}, tables = TABLES, triggers = [], versions = { appts: 11 }, failOn = null, mangle = null, needs = VISIT_APPT } = {}) {
  const cols = { ...needs, ...present };
  const sent = [];
  return {
    cols, sent,
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      sent.push(flat);
      if (/^SET SESSION /.test(flat)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(flat)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/FROM information_schema\.TABLES/.test(flat)) { const t = tables[params[0]]; return [t ? [t] : []]; }
      if (/FROM information_schema\.TRIGGERS/.test(flat)) return [triggers.map((name) => ({ name }))];
      if (/FROM information_schema\.INNODB_TABLES/.test(flat)) {
        if (versions === null) { const e = new Error('Access denied; you need the PROCESS privilege'); e.code = 'ER_SPECIFIC_ACCESS_DENIED_ERROR'; throw e; }
        return [[{ n: versions[params[0]] }]];
      }
      if (/FROM information_schema\.COLUMNS/.test(flat)) { const c = cols[`${params[0]}.${params[1]}`]; return [c ? [c] : []]; }
      const m = flat.match(/^ALTER TABLE (\w+) ADD COLUMN (\w+) (json) DEFAULT NULL COMMENT '(.*)', ALGORITHM=INSTANT$/);
      if (m) {
        if (failOn === `${m[1]}.${m[2]}`) { const e = new Error('Lock wait timeout exceeded'); e.code = 'ER_LOCK_WAIT_TIMEOUT'; throw e; }
        cols[`${m[1]}.${m[2]}`] = { type: m[3], nullable: 'YES', dflt: null, coll: null, extra: '', comment: m[4].replace(/''/g, "'") };
        if (mangle === `${m[1]}.${m[2]}`) cols[mangle].comment = '';     // a server that took the ALTER and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const asWritten = (c) => ({ type: c.type, nullable: 'YES', dflt: null, coll: null, extra: '', comment: c.comment });
const run = async (conn, apply, extra = {}) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l), ...extra }); return { ...r, out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));
/** Statements that change anything: everything but a SET SESSION and a SELECT. */
const writes = (conn) => conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));

describe('the column', () => {
  test('what it is: one nullable json column on appts, with a comment MySQL can hold', () => {
    expect(M.COLUMNS.map((c) => [c.table, c.name, c.type, c.coll])).toEqual([['appts', 'appt_attribution', 'json', null]]);
    expect(C.comment.length).toBeGreaterThan(40);
    expect(C.comment.length).toBeLessThanOrEqual(1024);     // MySQL's column-comment limit
    expect(M.ALTERS).toHaveLength(1);
    expect(M.ALTERS[0]).toMatch(/^ALTER TABLE appts ADD COLUMN appt_attribution json DEFAULT NULL COMMENT '.+', ALGORITHM=INSTANT$/);
    expect(M.NEEDS).toEqual([{ table: 'page_visits', name: 'appt_id' }]);
  });

  test('the comment names every key the code stores, and neither value it must never hold as a key', async () => {
    const { findBookingVisit } = require('../services/pageVisitService');
    const row = { id: 9, visited_at: '2026-12-29T00:00:00Z', host: 'h.example', src: 's', utm_source: 'a', utm_medium: 'b', utm_campaign: 'c', ref_host: 'r.example', ad: 'google' };
    const stored = await findBookingVisit({ query: async () => [[row]] }, { token: 'A'.repeat(22), viewId: 1 });
    expect(Object.keys(stored)).toHaveLength(10);
    const listed = C.comment.match(/\{([^}]*)\}/)[1].replace(/\([^)]*\)/g, '').split(',').map((k) => k.trim().split(' ')[0]);
    expect(listed).toEqual(Object.keys(stored));
    expect(C.comment).toContain('never the visit\'s token or its visitor_day_hash');
    expect(C.comment).toContain('a reschedule successor has none');
    expect(C.comment).toContain('show as text only');
  });

  test('ref/database.sql: appts has no trigger, and its one generated column is the STORED appt_end', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    expect(dump).not.toMatch(/CREATE TRIGGER [^\n]* ON `appts`/);
    const lines = dump.split('\n');
    const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `appts` '));
    const body = lines.slice(start, lines.findIndex((l, i) => i > start && l.startsWith(') ENGINE=')));
    expect(body.filter((l) => /GENERATED ALWAYS/.test(l)).map((l) => l.trim().split(' ')[0])).toEqual(['`appt_end`']);
  });

  test('ref/migrations/2026-12-29_leads_l3c_appt_attribution.sql holds the script\'s statement, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-29_leads_l3c_appt_attribution.sql'), 'utf8');
    const statements = body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l));
    expect(statements).toEqual(M.ALTERS.map((s) => s + ';'));
  });

  test('no file of this slice writes a schema name: the script asks about DATABASE() and qualifies no table', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/TABLE_SCHEMA = DATABASE\(\)|TRIGGER_SCHEMA = DATABASE\(\)/g).length).toBeGreaterThanOrEqual(5);
    expect(src).not.toMatch(/TABLE_SCHEMA\s*=\s*['"?]/);
    for (const s of M.ALTERS) expect(s).toMatch(/^ALTER TABLE appts /);          // a bare table name
    expect(src).not.toMatch(/`[A-Za-z0-9_]+`\.`?(appts|page_visits)/);
  });
});

describe('CHECK (no --apply)', () => {
  test('absent: the plan is printed, GO, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, [], 'GO — CHECK passed, nothing written. Next: node scripts/leadsL3cMigrate.js --apply']);
    expect(r.out).toContain(M.ALTERS[0] + ';');
    expect(r.out).toContain('Plan (1 statement):');
    expect(r.out).toContain('appts.appt_attribution: absent — to add');
    expect(writes(conn)).toEqual([]);
    expect(Object.keys(conn.cols)).toEqual(['page_visits.appt_id']);
  });

  test('it says how big the table is and that the change is instant', async () => {
    const r = await run(fakeConn(), false);
    expect(r.out).toContain('  · appts: about 2376 rows, 480 KB, ROW_FORMAT=Dynamic, instant row versions so far: 11 (the engine allows 64)');
    expect(r.out).toContain('  · ADD COLUMN … json DEFAULT NULL, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).');
  });

  test('an account that may not read the row-version count still gets its CHECK, and is told so', async () => {
    const r = await run(fakeConn({ versions: null }), false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('instant row versions so far: not readable by this account');
  });

  test('present as written: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn({ present: { [KEY]: asWritten(C) } });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — the column is in place as expected; nothing to apply. Next: land + deploy leads L3c.']);
    expect(r.out).toContain('appts.appt_attribution: as expected — nothing to do');
    expect(r.out).not.toContain('Plan (');
  });

  test('the next command names the schema it was run for', async () => {
    const r = await run(fakeConn(), false, { self: 'node scripts/leadsL3cMigrate.js --database other_test' });
    expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/leadsL3cMigrate.js --database other_test --apply');
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('absent: the ONE ALTER, verified, GO — and it is the only statement that writes', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect(alters(conn)).toEqual(M.ALTERS);
    expect(writes(conn)).toEqual(M.ALTERS);
    expect([r.ok, r.added]).toEqual([true, [KEY]]);
    expect(conn.cols[KEY]).toEqual(asWritten(C));
    expect(r.out).toContain('  ✓ verified: the column reads back exactly as written — type, NULL default, no collation, comment');
    expect(r.line).toBe('GO — migration applied. Next: the same on every other tenant schema (node scripts/tenants.js migrate scripts/leadsL3cMigrate.js --apply runs them all), then land + deploy leads L3c (any commit regenerates ref/database.sql).');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const again = await run(conn, true);
    expect([again.ok, again.added, writes(conn)]).toEqual([true, [], []]);
    expect(again.line).toMatch(/^GO — the column is in place as expected; nothing to apply\./);
  });

  test('the ALTER fails (a metadata lock it would not wait for): NO-GO, nothing added, and a re-run does it', async () => {
    const conn = fakeConn({ failOn: KEY });
    const first = await run(conn, true);
    expect([first.ok, first.added]).toEqual([false, []]);
    expect(first.line).toBe('NO-GO — could not add appts.appt_attribution: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER changes nothing. Re-run node scripts/leadsL3cMigrate.js (CHECK), then --apply.');
    expect(conn.cols[KEY]).toBeUndefined();
    const second = await run(fakeConn({ present: conn.cols, needs: {} }), true);
    expect([second.ok, second.added]).toEqual([true, [KEY]]);
  });

  test('a column that is there with another shape: NO-GO before the first write — nothing is added, nothing altered', async () => {
    for (const [what, row, says] of [
      ['type', { ...asWritten(C), type: 'text' }, 'appts.appt_attribution is text, not json'],
      ['not null', { ...asWritten(C), nullable: 'NO' }, 'appts.appt_attribution is NOT NULL'],
      ['default', { ...asWritten(C), dflt: '{}' }, 'appts.appt_attribution has the default "{}", not NULL'],
      ['collation', { ...asWritten(C), coll: GC }, 'appts.appt_attribution has the collation utf8mb4_general_ci, not none (a json column has none)'],
      ['extra', { ...asWritten(C), extra: 'VIRTUAL GENERATED' }, 'appts.appt_attribution carries "VIRTUAL GENERATED"'],
      ['comment', { ...asWritten(C), comment: 'something else' }, 'appts.appt_attribution has another comment'],
    ]) {
      for (const apply of [false, true]) {
        const conn = fakeConn({ present: { [KEY]: row } });
        const r = await run(conn, apply);
        expect([what, apply, r.ok, r.added, writes(conn)]).toEqual([what, apply, false, [], []]);
        expect([what, r.out.includes(says)]).toEqual([what, true]);
        expect([what, r.line]).toEqual([what, 'NO-GO — a column is there with another shape (above); this script alters nothing it did not add. Nothing was changed.']);
        expect(conn.cols[KEY]).toEqual(row);
      }
    }
  });

  test('a column that does not read back as written after the ALTER: NO-GO, do not deploy', async () => {
    const conn = fakeConn({ mangle: KEY });
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
    expect(alters(conn)).toHaveLength(1);
    expect(r.out).not.toContain('verified: the column reads back exactly as written');
  });

  test('a base the script does not expect: NO-GO, nothing sent', async () => {
    const T = TABLES;
    for (const [what, opts, says] of [
      ['the table missing', { tables: {} }, 'the table appts does not exist in this database'],
      ['another collation', { tables: { appts: { ...T.appts, coll: 'utf8mb4_0900_ai_ci' } } }, "appts's collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci"],
      ['another engine', { tables: { appts: { ...T.appts, engine: 'MyISAM' } } }, "appts is MyISAM, not InnoDB — ALGORITHM=INSTANT is InnoDB's"],
      ['a compressed table', { tables: { appts: { ...T.appts, rowFormat: 'Compressed' } } }, 'appts is ROW_FORMAT=Compressed — an instant ADD COLUMN is refused there'],
      ['a trigger on appts', { triggers: ['appts_bi'] }, 'appts has 1 trigger(s) (appts_bi) — it had none when this script was written; read them before adding a column'],
      ['leads L3a has not run', { needs: {} }, 'page_visits.appt_id does not exist — leads L3a\'s migration (scripts/leadsL3aMigrate.js) has not run on this database; run it first'],
    ]) {
      for (const apply of [false, true]) {
        const conn = fakeConn(opts);
        const r = await run(conn, apply);
        expect([what, apply, r.ok, writes(conn)]).toEqual([what, apply, false, []]);
        expect([what, r.out.includes(says)]).toEqual([what, true]);
        expect([what, r.line]).toEqual([what, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
      }
    }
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

  test('an unknown flag is a NO-GO before anything connects', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--aply'], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('NO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.');
  });
});

describe('the per-tenant runner takes it (node scripts/tenants.js migrate scripts/leadsL3cMigrate.js)', () => {
  const R = require('../services/platform/migrateTenants');
  const src = fs.readFileSync(SCRIPT, 'utf8');

  test('it is one script directly in scripts/, under its own name, and none the runner refuses by name', () => {
    const got = R.resolveScript('scripts/leadsL3cMigrate.js');
    expect(got.problem == null ? null : got.problem).toBeNull();
    expect(got.rel).toBe('scripts/leadsL3cMigrate.js');
    expect(got.source).toBe(src);
  });

  test('it takes its schema from the environment, has a read-only mode, and reads its port from the environment', () => {
    expect(R.takesSchemaFromEnv(src)).toBe(true);
    expect(R.hasApplyMode(src)).toBe(true);
    expect(R.readsPortFromEnv(src)).toBe(true);
    // each on its own: the env read and the option, so one cannot be dropped behind the other
    expect(src).toMatch(/database: args\.database \|\| process\.env\.database/);
    expect(src).toMatch(/port: process\.env\.port \? Number\(process\.env\.port\) : undefined/);
  });

  test('it loads no app module, so it derives nothing from tenant 1\'s environment', () => {
    expect(R.usesAppModules(src)).toBe(false);
    expect(src).not.toMatch(/require\(['"]\.\.\/(lib|services|routes|startup)\//);
  });
});
