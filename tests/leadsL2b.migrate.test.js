/**
 * Leads L2b — scripts/leadsL2bMigrate.js, against a scripted connection.
 *
 * What a mock CAN show: the statements the script would run and in what
 * order, that CHECK sends no ALTER, that --apply does only what is not done,
 * that the one comment it changes is changed only from the exact text L2a
 * wrote, that a column of another shape stops the run before the first write,
 * and that the migration file holds the script's own statements. That MySQL
 * accepts the statements — ALGORITHM=INSTANT for the two ADDs and for the
 * comment-only MODIFY of a json column — and reads them back as written is the
 * twin's: tests/leadsL2b.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL2b.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/leadsL2bMigrate');
const L2A = require('../scripts/leadsL2aMigrate');

const GC = 'utf8mb4_general_ci';
const key = (c) => `${c.table}.${c.name}`;
const TABLES = { booking_views: { coll: GC, engine: 'InnoDB', rowFormat: 'Dynamic', n: 7, bytes: 16384 }, appts: { coll: GC, engine: 'InnoDB', rowFormat: 'Dynamic', n: 2376, bytes: 491520 } };
const [MODE, TEXT, INTAKE] = M.COLUMNS;
const asWritten = (c, comment = c.comment) => ({ type: c.type, nullable: 'YES', dflt: null, coll: c.coll, extra: '', comment });
// The base this script is written for: L2a has run, L2b has not.
const AFTER_L2A = () => ({ [key(INTAKE)]: asWritten(INTAKE, M.L2A_INTAKE_COMMENT) });
const ALL_DONE = () => Object.fromEntries(M.COLUMNS.map((c) => [key(c), asWritten(c)]));

/** A connection over a set of present columns; an ALTER does to them exactly what the script wrote. */
function fakeConn({ present = AFTER_L2A(), tables = TABLES, triggers = [], versions = { booking_views: 3, appts: 9 }, failOn = null, mangle = null } = {}) {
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
      const m = flat.match(/^ALTER TABLE (\w+) (ADD|MODIFY) COLUMN (\w+) (json|varchar\(\d+\)) DEFAULT NULL COMMENT '(.*)', ALGORITHM=INSTANT$/);
      if (m) {
        const k = `${m[1]}.${m[3]}`;
        if (failOn === k) { const e = new Error('Lock wait timeout exceeded'); e.code = 'ER_LOCK_WAIT_TIMEOUT'; throw e; }
        if (m[2] === 'ADD' && cols[k]) throw new Error('Duplicate column name ' + k);
        if (m[2] === 'MODIFY' && !cols[k]) throw new Error('Unknown column ' + k);
        cols[k] = { type: m[4], nullable: 'YES', dflt: null, coll: m[4] === 'json' ? null : GC, extra: '', comment: m[5].replace(/''/g, "'") };
        if (mangle === k) cols[k].comment = '';                          // a server that took the ALTER and stored something else
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const run = async (conn, apply) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l) }); return { ...r, out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));

describe('the three statements', () => {
  test('what they are: two nullable varchar columns on booking_views, and the comment of appts.appt_intake', () => {
    expect(M.COLUMNS.map((c) => [c.kind, c.table, c.name, c.type, c.coll])).toEqual([
      ['add', 'booking_views', 'sms_consent_mode', 'varchar(12)', GC],
      ['add', 'booking_views', 'sms_consent_text', 'varchar(600)', GC],
      ['comment', 'appts', 'appt_intake', 'json', null],
    ]);
    for (const c of M.COLUMNS) {
      expect(c.comment.length).toBeGreaterThan(40);
      expect(c.comment.length).toBeLessThanOrEqual(1024);     // MySQL's column-comment limit
    }
    expect(M.ALTERS).toHaveLength(3);
    expect(M.ALTERS[0]).toMatch(/^ALTER TABLE booking_views ADD COLUMN sms_consent_mode varchar\(12\) DEFAULT NULL COMMENT '.+', ALGORITHM=INSTANT$/);
    expect(M.ALTERS[1]).toMatch(/^ALTER TABLE booking_views ADD COLUMN sms_consent_text varchar\(600\) DEFAULT NULL COMMENT '.+', ALGORITHM=INSTANT$/);
    expect(M.ALTERS[2]).toMatch(/^ALTER TABLE appts MODIFY COLUMN appt_intake json DEFAULT NULL COMMENT '.+', ALGORITHM=INSTANT$/);
    expect(M.ALTERS).toEqual(M.COLUMNS.map(M.alterSql));
  });

  test('the widths are the code\'s: every mode fits varchar(12), the wording\'s limit is 600', () => {
    const BC = require('../lib/bookingConsent');
    for (const m of BC.MODES) expect([m, m.length <= 12]).toEqual([m, true]);
    expect(TEXT.type).toBe(`varchar(${BC.TEXT_MAX})`);
    for (const m of BC.MODES) expect([m, MODE.comment.includes(m)]).toEqual([m, true]);
  });

  test('the comment L2a wrote, frozen here, is the one that script holds — and the MODIFY restates the column as L2a made it', () => {
    const l2a = L2A.COLUMNS.find((c) => c.table === 'appts' && c.name === 'appt_intake');
    expect(M.L2A_INTAKE_COMMENT).toBe(l2a.comment);
    expect(INTAKE.from).toBe(l2a.comment);
    expect(INTAKE.type).toBe(l2a.type);
    expect(INTAKE.comment).not.toBe(l2a.comment);
  });

  test('the new comment describes the snapshot the code writes: its keys, the question\'s keys, and every key of the consent block', () => {
    const BQ = require('../lib/bookingQuestions');
    const BC = require('../lib/bookingConsent');
    const consent = BC.evidence(BC.normalize('required', 'W'), { ticked: true, viewId: 1, host: 'h', ip: '1.2.3.4', userAgent: 'ua', at: new Date(0) });
    const snap = BQ.snapshot({ id: 1, slug: 's' }, [{ id: 'q', label: 'L', type: 'choice', required: true, options: ['a', 'b'] }], { q: 'a' }, { typedPhone: '3135550199', consent });
    expect(Object.keys(snap)).toContain('consent');
    expect(Object.keys(snap.consent)).toContain('ticked');
    for (const k of [...Object.keys(snap), ...Object.keys(snap.questions[0]), ...Object.keys(snap.consent), ...BC.MODES]) expect([k, INTAKE.comment.includes(k)]).toEqual([k, true]);
    expect(INTAKE.comment).toContain('web_form');
  });

  test('ref/database.sql: neither table has a trigger', () => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    expect(dump).not.toMatch(/CREATE TRIGGER [^\n]* ON `(appts|booking_views)`/);
  });

  test('ref/migrations/2026-12-28_leads_l2b_sms_consent.sql holds the script\'s statements, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_leads_l2b_sms_consent.sql'), 'utf8');
    const statements = body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l));
    expect(statements).toEqual(M.ALTERS.map((s) => s + ';'));
  });
});

describe('CHECK (no --apply)', () => {
  test('after L2a: the plan of three is printed, GO, and no ALTER was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line]).toEqual([true, [], 'GO — CHECK passed, nothing written. Next: node scripts/leadsL2bMigrate.js --apply']);
    for (const s of M.ALTERS) expect(r.out).toContain(s + ';');
    expect(r.out).toContain('Plan (3 statements):');
    expect(r.out).toContain('booking_views.sms_consent_mode: to do: add booking_views.sms_consent_mode');
    expect(r.out).toContain('appts.appt_intake: to do: set the comment of appts.appt_intake');
    expect(alters(conn)).toEqual([]);
    expect(conn.cols).toEqual(AFTER_L2A());
  });

  test('it says how big the tables are and that the changes are instant', async () => {
    const r = await run(fakeConn(), false);
    expect(r.out).toContain('  · booking_views: about 7 rows, 16 KB, ROW_FORMAT=Dynamic, instant row versions so far: 3');
    expect(r.out).toContain('  · appts: about 2376 rows, 480 KB, ROW_FORMAT=Dynamic, instant row versions so far: 9');
    expect(r.out).toContain('  · ADD COLUMN … varchar DEFAULT NULL and a COMMENT-only MODIFY, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing changed).');
  });

  test('an account that may not read the row-version count still gets its CHECK, and is told so', async () => {
    const r = await run(fakeConn({ versions: null }), false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('appts: about 2376 rows, 480 KB, ROW_FORMAT=Dynamic, instant row versions so far: not readable by this account');
  });

  test('only what is not done is planned', async () => {
    const conn = fakeConn({ present: { ...AFTER_L2A(), [key(MODE)]: asWritten(MODE) } });
    const r = await run(conn, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('Plan (2 statements):');
    expect(r.out).not.toContain(M.ALTERS[0] + ';');
    expect(r.out).toContain('booking_views.sms_consent_mode: as expected — nothing to do');
    const one = await run(fakeConn({ present: { ...ALL_DONE(), [key(INTAKE)]: asWritten(INTAKE, M.L2A_INTAKE_COMMENT) } }), false);
    expect(one.out).toContain('Plan (1 statement):');
    expect(one.out).toContain(M.ALTERS[2] + ';');
  });

  test('all three as written: GO, nothing to apply', async () => {
    const conn = fakeConn({ present: ALL_DONE() });
    const r = await run(conn, false);
    expect([r.ok, r.line, alters(conn)]).toEqual([true, 'GO — both columns and the comment are in place as expected; nothing to apply. Next: land + deploy leads L2b.', []]);
    expect(r.out).not.toContain('Plan (');
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low before anything else is asked — in CHECK too', async () => {
    for (const apply of [true, false]) {
      const conn = fakeConn();
      await run(conn, apply);
      expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
    }
  });

  test('after L2a: the three ALTERs in order, verified, GO', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect(alters(conn)).toEqual(M.ALTERS);
    expect([r.ok, r.added]).toEqual([true, ['booking_views.sms_consent_mode', 'booking_views.sms_consent_text', 'appts.appt_intake']]);
    expect(conn.cols).toEqual(ALL_DONE());
    expect(r.out).toContain('  ✓ verified: all three read back exactly as written — type, NULL default, collation, comment');
    expect(r.line).toBe('GO — migration applied. Next: land + deploy leads L2b (any commit regenerates ref/database.sql).');
  });

  test('run again: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    conn.sent.length = 0;
    const again = await run(conn, true);
    expect([again.ok, again.added, alters(conn)]).toEqual([true, [], []]);
  });

  test('a run that stopped part-way resumes with what is left — at each of the three', async () => {
    for (let i = 0; i < 3; i++) {
      const conn = fakeConn({ failOn: key(M.COLUMNS[i]) });
      const first = await run(conn, true);
      expect([i, first.ok, first.added]).toEqual([i, false, M.COLUMNS.slice(0, i).map(key)]);
      expect(first.line.startsWith(`NO-GO — could not ${i < 2 ? 'add' : 'set the comment of'} ${key(M.COLUMNS[i])}: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER changes nothing${i ? '; already done: ' + M.COLUMNS.slice(0, i).map(key).join(', ') : ''}. Re-run`)).toBe(true);
      expect(alters(conn)).toEqual(M.ALTERS.slice(0, i + 1));           // nothing after the failure was tried
      const resumed = fakeConn({ present: conn.cols });
      const second = await run(resumed, true);
      expect([i, alters(resumed)]).toEqual([i, M.ALTERS.slice(i)]);
      expect([second.ok, resumed.cols]).toEqual([true, ALL_DONE()]);
    }
  });

  test('a column that is there with another shape: NO-GO before the first write — nothing is added, nothing altered', async () => {
    for (const [what, c, row, says] of [
      ['type', MODE, { ...asWritten(MODE), type: 'varchar(20)' }, 'booking_views.sms_consent_mode is varchar(20), not varchar(12)'],
      ['not null', TEXT, { ...asWritten(TEXT), nullable: 'NO' }, 'booking_views.sms_consent_text is NOT NULL'],
      ['default', MODE, { ...asWritten(MODE), dflt: 'notice' }, 'booking_views.sms_consent_mode has the default "notice", not NULL'],
      ['collation', TEXT, { ...asWritten(TEXT), coll: 'utf8mb4_bin' }, 'booking_views.sms_consent_text has the collation utf8mb4_bin, not utf8mb4_general_ci'],
      ['extra', MODE, { ...asWritten(MODE), extra: 'VIRTUAL GENERATED' }, 'booking_views.sms_consent_mode carries "VIRTUAL GENERATED"'],
      ['comment', TEXT, { ...asWritten(TEXT), comment: 'something else' }, 'booking_views.sms_consent_text has another comment'],
      // appt_intake: any comment that is neither L2a's nor this script's is not this script's to replace
      ['intake comment', INTAKE, asWritten(INTAKE, 'edited by hand'), 'appts.appt_intake has another comment'],
      ['intake comment empty', INTAKE, asWritten(INTAKE, ''), 'appts.appt_intake has another comment'],
      ['intake type', INTAKE, { ...asWritten(INTAKE, M.L2A_INTAKE_COMMENT), type: 'text' }, 'appts.appt_intake is text, not json'],
      ['intake not null', INTAKE, { ...asWritten(INTAKE, M.L2A_INTAKE_COMMENT), nullable: 'NO' }, 'appts.appt_intake is NOT NULL'],
      ['intake default', INTAKE, { ...asWritten(INTAKE, M.L2A_INTAKE_COMMENT), dflt: '{}' }, 'appts.appt_intake has the default "{}", not NULL'],
      ['intake collation', INTAKE, { ...asWritten(INTAKE, M.L2A_INTAKE_COMMENT), coll: GC }, 'appts.appt_intake has the collation utf8mb4_general_ci, not none (a json column has none)'],
    ]) {
      const present = { ...AFTER_L2A(), [key(c)]: row };
      const conn = fakeConn({ present });
      const r = await run(conn, true);
      expect([what, r.ok, r.added, alters(conn)]).toEqual([what, false, [], []]);
      expect([what, r.out.includes(says)]).toEqual([what, true]);
      expect([what, r.line]).toEqual([what, 'NO-GO — a column is not as this script expects (above); it alters nothing it did not expect. Nothing was changed.']);
      expect(conn.cols).toEqual(present);
    }
  });

  test('appts.appt_intake absent — L2a has not run: NO-GO, and the two columns are not added either', async () => {
    const conn = fakeConn({ present: {} });
    const r = await run(conn, true);
    expect([r.ok, r.added, alters(conn), conn.cols]).toEqual([false, [], [], {}]);
    expect(r.out).toContain("appts.appt_intake does not exist — leads L2a's migration (scripts/leadsL2aMigrate.js) has not run on this database");
    expect(r.line).toBe('NO-GO — a column is not as this script expects (above); it alters nothing it did not expect. Nothing was changed.');
  });

  test('a result that does not read back as written after the ALTER: NO-GO, do not deploy — for an added column and for the comment', async () => {
    for (const c of [TEXT, INTAKE]) {
      const conn = fakeConn({ mangle: key(c) });
      const r = await run(conn, true);
      expect([key(c), r.ok, r.line]).toEqual([key(c), false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.']);
      expect(alters(conn)).toHaveLength(3);
      expect(r.out).toContain(`${key(c)} has another comment`);
      expect(r.out).not.toContain('verified: all three read back exactly as written');
    }
  });

  test('columnState: done only when everything matches; the L2a comment is "not done", never a problem', async () => {
    const st = (present, c) => M.columnState(fakeConn({ present }), c);
    expect(await st({}, MODE)).toEqual({ exists: false, done: false, problems: [] });
    expect(await st({ [key(MODE)]: asWritten(MODE) }, MODE)).toEqual({ exists: true, done: true, problems: [] });
    expect(await st(AFTER_L2A(), INTAKE)).toEqual({ exists: true, done: false, problems: [] });
    expect(await st(ALL_DONE(), INTAKE)).toEqual({ exists: true, done: true, problems: [] });
    // an added column carrying L2a's comment is not "to do": `from` is the comment column's alone
    expect(await st({ [key(MODE)]: asWritten(MODE, M.L2A_INTAKE_COMMENT) }, MODE)).toEqual({ exists: true, done: false, problems: ['booking_views.sms_consent_mode has another comment'] });
  });

  test('a base the script does not expect: NO-GO, nothing sent', async () => {
    const T = TABLES;
    for (const [what, opts, says] of [
      ['a table missing', { tables: { booking_views: T.booking_views } }, 'the table appts does not exist in this database'],
      ['another collation', { tables: { ...T, booking_views: { ...T.booking_views, coll: 'utf8mb4_0900_ai_ci' } } }, "booking_views's collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci"],
      ['another engine', { tables: { ...T, appts: { ...T.appts, engine: 'MyISAM' } } }, "appts is MyISAM, not InnoDB — ALGORITHM=INSTANT is InnoDB's"],
      ['a compressed table', { tables: { ...T, booking_views: { ...T.booking_views, rowFormat: 'Compressed' } } }, 'booking_views is ROW_FORMAT=Compressed — an instant ADD COLUMN is refused there'],
      ['a trigger', { triggers: ['bv_bu'] }, 'appts / booking_views have 1 trigger(s) (bv_bu) — they had none when this script was written; read them before altering a column'],
    ]) {
      const conn = fakeConn(opts);
      const r = await run(conn, true);
      expect([what, r.ok, alters(conn)]).toEqual([what, false, []]);
      expect([what, r.out.includes(says)]).toEqual([what, true]);
      expect([what, r.line]).toEqual([what, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
    }
  });
});

describe('the script file', () => {
  test('an unknown flag is a NO-GO before anything connects', () => {
    for (const args of [['--aply'], ['--apply', '--apply'], ['--apply', 'x']]) {
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'leadsL2bMigrate.js'), ...args],
        { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
      expect([args, r.status]).toEqual([args, 1]);
      expect(r.stdout).toContain('NO-GO — pass nothing (CHECK) or --apply. Nothing was changed.');
    }
  });

  test('its header says what breaks when the code deploys first', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'leadsL2bMigrate.js'), 'utf8');
    expect(src).toContain('DEPLOY ORDER (SQL first)');
    expect(src).toContain('saving a booking view (create or edit, any field) answers 500 until this');
    // …and that claim is the code's: the save route names both columns, the public route reads the row whole
    const routeFields = fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.bookingViews.js'), 'utf8');
    expect(routeFields).toMatch(/'sms_consent_mode',\s*'sms_consent_text'/);
    const pub = fs.readFileSync(path.join(__dirname, '..', 'routes', 'booking.js'), 'utf8');
    expect(pub).not.toMatch(/SELECT[^;`]*sms_consent_(mode|text)/);
  });
});
