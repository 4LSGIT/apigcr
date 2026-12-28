/**
 * Leads L2a — scripts/leadsL2aMigrate.js, against a scripted connection.
 *
 * What a mock CAN show: the statements the script would run and in what
 * order, that CHECK sends no ALTER, that --apply adds only what is absent,
 * that a column of another shape stops the run before the first write, that
 * the CHECK output says how the ALTER runs, and that the migration file holds
 * the script's own statements. That MySQL accepts the statements — json,
 * ALGORITHM=INSTANT on a table with a stored generated column — and reads them
 * back as written is the twin's: tests/leadsL2a.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL2a.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/leadsL2aMigrate');

const GC = 'utf8mb4_general_ci';
const key = (c) => `${c.table}.${c.name}`;
const TABLES = { booking_views: { coll: GC, engine: 'InnoDB', rowFormat: 'Dynamic', n: 7, bytes: 16384 }, appts: { coll: GC, engine: 'InnoDB', rowFormat: 'Dynamic', n: 2376, bytes: 491520 } };

/** A connection over a set of present columns; an ALTER adds its column exactly as the script wrote it. */
function fakeConn({ present = {}, tables = TABLES, triggers = [], versions = { booking_views: 3, appts: 9 }, failOn = null, mangle = null } = {}) {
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
const run = async (conn, apply) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l) }); return { ...r, out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));

describe('the two columns', () => {
  test('what they are: nullable json with a comment, on booking_views and appts', () => {
    expect(M.COLUMNS.map((c) => [c.table, c.name, c.type])).toEqual([
      ['booking_views', 'questions', 'json'],
      ['appts', 'appt_intake', 'json'],
    ]);
    for (const c of M.COLUMNS) {
      expect(c.comment.length).toBeGreaterThan(40);
      expect(c.comment.length).toBeLessThanOrEqual(1024);     // MySQL's column-comment limit
    }
    expect(M.ALTERS).toHaveLength(2);
    for (const s of M.ALTERS) expect(s).toMatch(/^ALTER TABLE (booking_views|appts) ADD COLUMN \w+ json DEFAULT NULL COMMENT '.+', ALGORITHM=INSTANT$/);
  });

  test('the comments describe the shape the code writes: the snapshot\'s keys and the question\'s keys', () => {
    const BQ = require('../lib/bookingQuestions');
    const snap = BQ.snapshot({ id: 1, slug: 's' }, [{ id: 'q', label: 'L', type: 'choice', required: true, options: ['a', 'b'] }], { q: 'a' }, { typedPhone: '3135550199' });
    const intake = M.COLUMNS.find((c) => c.name === 'appt_intake').comment;
    for (const k of [...Object.keys(snap), ...Object.keys(snap.questions[0])]) expect([k, intake.includes(k)]).toEqual([k, true]);
    const questions = M.COLUMNS.find((c) => c.name === 'questions').comment;
    for (const k of [...Object.keys(BQ.forPage(snap.questions)[0]), ...BQ.TYPES]) expect([k, questions.includes(k)]).toEqual([k, true]);
  });

  test('ref/database.sql: appts has no trigger, and its one generated column is the STORED appt_end', () => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    expect(dump).not.toMatch(/CREATE TRIGGER [^\n]* ON `appts`/);
    const lines = dump.split('\n');
    const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `appts` '));
    const body = lines.slice(start, lines.findIndex((l, i) => i > start && l.startsWith(') ENGINE=')));
    expect(body.filter((l) => /GENERATED ALWAYS/.test(l)).map((l) => l.trim().split(' ')[0])).toEqual(['`appt_end`']);
  });

  test('ref/migrations/2026-12-28_leads_l2a_columns.sql holds the script\'s statements, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_leads_l2a_columns.sql'), 'utf8');
    const statements = body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l));
    expect(statements).toEqual(M.ALTERS.map((s) => s + ';'));
  });
});

describe('CHECK (no --apply)', () => {
  test('all absent: the plan is printed, GO, and no ALTER was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, [], 'GO — CHECK passed, nothing written. Next: node scripts/leadsL2aMigrate.js --apply']);
    for (const s of M.ALTERS) expect(r.out).toContain(s + ';');
    expect(r.out).toContain('Plan (2 statements):');
    expect(alters(conn)).toEqual([]);
    expect(conn.cols).toEqual({});
  });

  test('it says how big the tables are and that the change is instant', async () => {
    const r = await run(fakeConn(), false);
    expect(r.out).toContain('  · booking_views: about 7 rows, 16 KB, ROW_FORMAT=Dynamic, instant row versions so far: 3');
    expect(r.out).toContain('  · appts: about 2376 rows, 480 KB, ROW_FORMAT=Dynamic, instant row versions so far: 9');
    expect(r.out).toContain('  · ADD COLUMN … json DEFAULT NULL, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).');
  });

  test('an account that may not read the row-version count still gets its CHECK, and is told so', async () => {
    const r = await run(fakeConn({ versions: null }), false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('appts: about 2376 rows, 480 KB, ROW_FORMAT=Dynamic, instant row versions so far: not readable by this account');
  });

  test('only what is absent is planned', async () => {
    const conn = fakeConn({ present: { [key(M.COLUMNS[0])]: asWritten(M.COLUMNS[0]) } });
    const r = await run(conn, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('Plan (1 statement):');
    expect(r.out).not.toContain(M.ALTERS[0] + ';');
    expect(r.out).toContain('booking_views.questions: present, as expected');
  });

  test('both present as written: GO, nothing to apply', async () => {
    const conn = fakeConn({ present: Object.fromEntries(M.COLUMNS.map((c) => [key(c), asWritten(c)])) });
    const r = await run(conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — both columns are in place as expected; nothing to apply. Next: land + deploy leads L2a.']);
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
  });

  test('both absent: the two ALTERs in order, verified, GO', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect(alters(conn)).toEqual(M.ALTERS);
    expect([r.ok, r.added]).toEqual([true, ['booking_views.questions', 'appts.appt_intake']]);
    expect(r.out).toContain('  ✓ verified: both columns read back exactly as written — json, NULL default, comment');
    expect(r.line).toBe('GO — migration applied. Next: land + deploy leads L2a (any commit regenerates ref/database.sql).');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const again = await run(conn, true);
    expect([again.ok, again.added, alters(conn)]).toEqual([true, [], []]);
  });

  test('a run that stopped after the first column resumes with the other', async () => {
    const conn = fakeConn({ failOn: 'appts.appt_intake' });
    const first = await run(conn, true);
    expect([first.ok, first.added]).toEqual([false, ['booking_views.questions']]);
    expect(first.line).toMatch(/^NO-GO — adding appts\.appt_intake failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded\. A failed ALTER adds nothing; already added: booking_views\.questions\./);
    const resumed = fakeConn({ present: conn.cols });
    const second = await run(resumed, true);
    expect(alters(resumed)).toEqual(M.ALTERS.slice(1));
    expect(second.ok).toBe(true);
  });

  test('a column that is there with another shape: NO-GO before the first write — nothing is added, nothing altered', async () => {
    const c = M.COLUMNS[1];
    for (const [what, row, says] of [
      ['type', { ...asWritten(c), type: 'text' }, 'appts.appt_intake is text, not json'],
      ['not null', { ...asWritten(c), nullable: 'NO' }, 'appts.appt_intake is NOT NULL'],
      ['default', { ...asWritten(c), dflt: '{}' }, 'appts.appt_intake has the default "{}", not NULL'],
      ['collation', { ...asWritten(c), coll: GC }, 'appts.appt_intake has the collation utf8mb4_general_ci — a json column has none'],
      ['extra', { ...asWritten(c), extra: 'VIRTUAL GENERATED' }, 'appts.appt_intake carries "VIRTUAL GENERATED"'],
      ['comment', { ...asWritten(c), comment: 'something else' }, 'appts.appt_intake has another comment'],
    ]) {
      const conn = fakeConn({ present: { [key(c)]: row } });
      const r = await run(conn, true);
      expect([what, r.ok, r.added, alters(conn)]).toEqual([what, false, [], []]);
      expect([what, r.out.includes(says)]).toEqual([what, true]);
      expect([what, r.line]).toEqual([what, 'NO-GO — a column is there with another shape (above); this script never alters a column. Nothing was changed.']);
    }
  });

  test('a column that does not read back as written after the ALTER: NO-GO, do not deploy', async () => {
    const conn = fakeConn({ mangle: 'appts.appt_intake' });
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
    expect(alters(conn)).toHaveLength(2);
    expect(r.out).not.toContain('verified: both columns read back exactly as written');
  });

  test('a base the script does not expect: NO-GO, nothing sent', async () => {
    const T = TABLES;
    for (const [what, opts, says] of [
      ['a table missing', { tables: { booking_views: T.booking_views } }, 'the table appts does not exist in this database'],
      ['another collation', { tables: { ...T, booking_views: { ...T.booking_views, coll: 'utf8mb4_0900_ai_ci' } } }, "booking_views's collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci"],
      ['another engine', { tables: { ...T, appts: { ...T.appts, engine: 'MyISAM' } } }, "appts is MyISAM, not InnoDB — ALGORITHM=INSTANT is InnoDB's"],
      ['a compressed table', { tables: { ...T, appts: { ...T.appts, rowFormat: 'Compressed' } } }, 'appts is ROW_FORMAT=Compressed — an instant ADD COLUMN is refused there'],
      ['a trigger on appts', { triggers: ['appts_bi'] }, 'appts has 1 trigger(s) (appts_bi) — it had none when this script was written; read them before adding a column'],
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
  test('an unknown flag is a NO-GO before anything connects', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'leadsL2aMigrate.js'), '--aply'],
      { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('NO-GO — pass nothing (CHECK) or --apply. Nothing was changed.');
  });
});
