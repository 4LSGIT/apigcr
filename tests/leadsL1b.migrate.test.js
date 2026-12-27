/**
 * Leads L1b — scripts/leadsL1bMigrate.js, against a scripted connection.
 *
 * What a mock CAN show: the statements the script would run and in what
 * order, that CHECK sends no ALTER, that --apply adds only what is absent,
 * that a column of another shape stops the run before the first write, and
 * that the migration file holds the script's own statements. That MySQL
 * accepts the statements and reads them back as written is the twin's:
 * tests/leadsL1b.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL1b.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/leadsL1bMigrate');

const GC = 'utf8mb4_general_ci';
const key = (c) => `${c.table}.${c.name}`;

/** A connection over a set of present columns; an ALTER adds its column exactly as the script wrote it. */
function fakeConn({ present = {}, tables = { booking_views: { coll: GC, engine: 'InnoDB' }, brands: { coll: GC, engine: 'InnoDB' } }, failOn = null, mangle = null } = {}) {
  const cols = { ...present };
  const sent = [];
  return {
    cols, sent,
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      sent.push(flat);
      if (/^SET SESSION /.test(flat)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(flat)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/FROM information_schema\.TABLES/.test(flat)) { const t = tables[params[0]]; return [t ? [t] : []]; }
      if (/FROM information_schema\.COLUMNS/.test(flat)) { const c = cols[`${params[0]}.${params[1]}`]; return [c ? [c] : []]; }
      const m = flat.match(/^ALTER TABLE (\w+) ADD COLUMN (\w+) (varchar\(\d+\)) DEFAULT NULL COMMENT '(.*)'$/);
      if (m) {
        if (failOn === `${m[1]}.${m[2]}`) { const e = new Error('Lock wait timeout exceeded'); e.code = 'ER_LOCK_WAIT_TIMEOUT'; throw e; }
        cols[`${m[1]}.${m[2]}`] = { type: m[3], nullable: 'YES', dflt: null, coll: GC, extra: '', comment: m[4].replace(/''/g, "'") };
        if (mangle === `${m[1]}.${m[2]}`) cols[mangle].comment = '';     // a server that took the ALTER and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const asWritten = (c) => ({ type: c.type, nullable: 'YES', dflt: null, coll: GC, extra: '', comment: c.comment });
const run = async (conn, apply) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l) }); return { ...r, out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));

describe('the three columns', () => {
  test('what they are: nullable varchars with a comment, on booking_views and brands', () => {
    expect(M.COLUMNS.map((c) => [c.table, c.name, c.type])).toEqual([
      ['booking_views', 'create_case_type', 'varchar(40)'],
      ['booking_views', 'share_image_url', 'varchar(500)'],
      ['brands', 'share_image_url', 'varchar(500)'],
    ]);
    for (const c of M.COLUMNS) {
      expect(c.comment.length).toBeGreaterThan(40);
      expect(c.comment.length).toBeLessThanOrEqual(1024);     // MySQL's column-comment limit
    }
    expect(M.ALTERS).toHaveLength(3);
    for (const s of M.ALTERS) expect(s).toMatch(/^ALTER TABLE (booking_views|brands) ADD COLUMN \w+ varchar\(\d+\) DEFAULT NULL COMMENT '.+'$/);
  });

  test('create_case_type is as wide as cases.case_type, the column its value is written to', () => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
    const start = dump.findIndex((l) => l.startsWith('CREATE TABLE `cases` '));
    const line = dump.slice(start).find((l) => l.trim().startsWith('`case_type`'));
    expect(line).toMatch(/^\s*`case_type` varchar\(40\) /);
  });

  test('ref/migrations/2026-12-28_leads_l1b_columns.sql holds the script\'s statements, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_leads_l1b_columns.sql'), 'utf8');
    const statements = body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l));
    expect(statements).toEqual(M.ALTERS.map((s) => s + ';'));
  });
});

describe('CHECK (no --apply)', () => {
  test('all absent: the plan is printed, GO, and no ALTER was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, [], 'GO — CHECK passed, nothing written. Next: node scripts/leadsL1bMigrate.js --apply']);
    for (const s of M.ALTERS) expect(r.out).toContain(s + ';');
    expect(r.out).toContain('Plan (3 statements):');
    expect(alters(conn)).toEqual([]);
    expect(conn.cols).toEqual({});
  });

  test('only what is absent is planned', async () => {
    const conn = fakeConn({ present: { [key(M.COLUMNS[0])]: asWritten(M.COLUMNS[0]) } });
    const r = await run(conn, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('Plan (2 statements):');
    expect(r.out).not.toContain(M.ALTERS[0] + ';');
    expect(r.out).toContain('booking_views.create_case_type: present, as expected');
  });

  test('all present as written: GO, nothing to apply', async () => {
    const conn = fakeConn({ present: Object.fromEntries(M.COLUMNS.map((c) => [key(c), asWritten(c)])) });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — all three columns are in place as expected; nothing to apply. Next: land + deploy leads L1b.']);
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('all absent: the three ALTERs in order, verified, GO', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect(alters(conn)).toEqual(M.ALTERS);
    expect([r.ok, r.added]).toEqual([true, ['booking_views.create_case_type', 'booking_views.share_image_url', 'brands.share_image_url']]);
    expect(r.line).toBe('GO — migration applied. Next: land + deploy leads L1b (any commit regenerates ref/database.sql).');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const again = await run(conn, true);
    expect([again.ok, again.added, alters(conn)]).toEqual([true, [], []]);
  });

  test('a run that stopped after the first column resumes with the other two', async () => {
    const conn = fakeConn({ failOn: 'booking_views.share_image_url' });
    const first = await run(conn, true);
    expect([first.ok, first.added]).toEqual([false, ['booking_views.create_case_type']]);
    expect(first.line).toMatch(/^NO-GO — adding booking_views\.share_image_url failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded\. A failed ALTER adds nothing; already added: booking_views\.create_case_type\./);
    const resumed = fakeConn({ present: conn.cols });
    const second = await run(resumed, true);
    expect(alters(resumed)).toEqual(M.ALTERS.slice(1));
    expect(second.ok).toBe(true);
  });

  test('a column that is there with another shape: NO-GO before the first write — nothing is added, nothing altered', async () => {
    const c = M.COLUMNS[2];
    for (const [what, row, says] of [
      ['type', { ...asWritten(c), type: 'varchar(255)' }, 'brands.share_image_url is varchar(255), not varchar(500)'],
      ['not null', { ...asWritten(c), nullable: 'NO' }, 'brands.share_image_url is NOT NULL'],
      ['default', { ...asWritten(c), dflt: '' }, 'brands.share_image_url has the default "", not NULL'],
      ['collation', { ...asWritten(c), coll: 'utf8mb4_0900_ai_ci' }, 'brands.share_image_url has the collation utf8mb4_0900_ai_ci, not utf8mb4_general_ci'],
      ['comment', { ...asWritten(c), comment: 'something else' }, 'brands.share_image_url has another comment'],
    ]) {
      const conn = fakeConn({ present: { [key(c)]: row } });
      const r = await run(conn, true);
      expect([what, r.ok, r.added, alters(conn)]).toEqual([what, false, [], []]);
      expect([what, r.out.includes(says)]).toEqual([what, true]);
      expect([what, r.line]).toEqual([what, 'NO-GO — a column is there with another shape (above); this script never alters a column. Nothing was changed.']);
    }
  });

  test('a column that does not read back as written after the ALTER: NO-GO, do not deploy', async () => {
    const conn = fakeConn({ mangle: 'booking_views.share_image_url' });
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
    expect(alters(conn)).toHaveLength(3);
    expect(r.out).not.toContain('verified: all three columns read back exactly as written');
  });

  test('a table missing, or on another collation: NO-GO, nothing sent', async () => {
    const gone = fakeConn({ tables: { booking_views: { coll: GC, engine: 'InnoDB' } } });
    const r1 = await run(gone, true);
    expect([r1.ok, alters(gone)]).toEqual([false, []]);
    expect(r1.out).toContain('the table brands does not exist in this database');
    const other = fakeConn({ tables: { booking_views: { coll: 'utf8mb4_0900_ai_ci', engine: 'InnoDB' }, brands: { coll: GC, engine: 'InnoDB' } } });
    const r2 = await run(other, true);
    expect([r2.ok, alters(other)]).toEqual([false, []]);
    expect(r2.out).toContain("booking_views's collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci");
  });
});

describe('the command line', () => {
  test('an unknown flag is a NO-GO before anything connects', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'leadsL1bMigrate.js'), '--aply'],
      { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('NO-GO — pass nothing (CHECK) or --apply. Nothing was changed.');
  });
});
