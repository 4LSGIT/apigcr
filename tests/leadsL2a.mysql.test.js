/**
 * Leads L2a on real MySQL — the two json columns, the migration script that
 * adds them, and what createAppt stores of a booking's answers.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (e.g. yc_leads_l2a_test):
 * it drops and rebuilds every table it touches, and sibling twins (leadsL1b,
 * leadsL1c, bookingSrcTag) build the same names. Tables are lifted from
 * ref/database.sql with their key / AUTO_INCREMENT blocks
 * (tests/helpers/commsArchiveSchema.js), FK constraints left out; `appts`
 * keeps its STORED generated column appt_end, which is what an INSTANT ADD
 * COLUMN has to get past. The two L2a columns are dropped first when the dump
 * already holds them, so the script is always proven from "absent".
 *
 * Real apptService.createAppt, logService, lib/withTransaction and
 * lib/bookingQuestions on a real pool; routes/booking.js's own loadView.
 * Stubbed: the sequence engine, Google Calendar, SMS / email, hooks, the
 * event emit and the alert writer — none is this slice's.
 *
 * What it pins on the engine (a mocked query cannot):
 *   - scripts/leadsL2aMigrate.js: CHECK writes nothing; --apply adds both
 *     columns with ALGORITHM=INSTANT (the engine accepts it on `appts`), as
 *     nullable json with the comments; a second run changes nothing; a run
 *     that found one column resumes with the other; a column of another shape
 *     and a trigger on `appts` are refused with nothing added;
 *   - booking_views.questions: the list the editor's rule accepts is stored
 *     and read back equal whatever order MySQL keeps the keys in, and
 *     loadView hands the booking the same list; a stored value the rule
 *     refuses is ignored and alerted, the view still served;
 *   - appts.appt_intake: createAppt stores the snapshot in the appointment's
 *     own transaction and it reads back equal (compared with keys sorted —
 *     MySQL re-orders them); a visitor's markup, quotes, backslashes, emoji
 *     and line breaks come back byte for byte; appt_note holds the note and
 *     nothing of the answers; a caller without a snapshot leaves NULL;
 *   - the creation log row: one line per question and the typed number, in
 *     log_data as text;
 *   - the appointment and its answers are one write: when the log entry
 *     fails, neither exists.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/leadsL2a.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l2a npx jest tests/leadsL2a.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l2a_test npx jest tests/leadsL2a.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');

jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/gcalService', () => ({
  createEvent:    jest.fn(async () => ({ id: 'gcal-evt-1' })),
  deleteEvent:    jest.fn(async () => ({})),
  _resolveTarget: jest.fn(async () => ({ calendarId: 'firm@example.com' })),
}));
jest.mock('../lib/sequenceEngine', () => ({
  cancelSequences: jest.fn(async () => ({})),
  cancelByApptId:  jest.fn(async () => ({})),
  enrollContact:   jest.fn(async () => ({})),
}));
jest.mock('../services/hookService', () => ({ executeHook: jest.fn(async () => ({})) }));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(() => Promise.resolve()) }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { withTransaction } = require('../lib/withTransaction');
const { alert } = require('../lib/alerting');
const domainEvents = require('../lib/domainEvents');
const hookService = require('../services/hookService');
const calendarTypeService = require('../services/calendarTypeService');
const apptService = require('../services/apptService');
const logService = require('../services/logService');
const BQ = require('../lib/bookingQuestions');
const M = require('../scripts/leadsL2aMigrate');
const { loadView } = require('../routes/booking')._test;

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL2a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['appts', 'booking_views', 'log', 'contacts', 'users', 'hooks'];
const DATA = ['appts', 'booking_views', 'log'];

const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const ODD = 'O\'Brien said "no" \\ back\\\\slash \u2014 caf\u00e9 \ud83d\ude00\nsecond line\ttab %27 %3Cb%3E';
const ASKED = [
  { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
  { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'] },
  { id: 'q_emp', label: 'Employer', type: 'short_text', required: false },
  { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false },
];
const BASE = { contact_id: 77, appt_length: 30, appt_type: 'Consultation', appt_platform: 'Zoom', appt_date: '2026-09-10 14:00', source: 'client', appt_view_id: 7 };

/** Key order is MySQL's to choose: compare with every object's keys sorted. */
const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
  : (v && typeof v === 'object') ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const flush = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };

d('leads L2a on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const withConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  const l2aColumns = async () => (await q(
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c, COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLUMN_COMMENT AS cm
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
        AND ((TABLE_NAME = 'booking_views' AND COLUMN_NAME = 'questions') OR (TABLE_NAME = 'appts' AND COLUMN_NAME = 'appt_intake'))
      ORDER BY 1`));
  const dropL2a = async () => {
    for (const { c } of await l2aColumns()) { const [t, n] = c.split('.'); await q(`ALTER TABLE \`${t}\` DROP COLUMN \`${n}\``); }
  };
  const run = async (apply) => { const said = []; const r = await withConn((c) => M.run(c, { apply, say: (x) => said.push(String(x)) })); return { ...r, said: said.join('\n') }; };
  const apptCount = async () => Number((await q('SELECT COUNT(*) AS n FROM appts'))[0].n);
  const seedView = async (id, slug, questions) => {
    await q(`INSERT INTO booking_views (id, slug, title, active, appt_type, platform, appt_length, granularity_min, provider_mode, provider_ids, identity_mode, confirm_template, questions)
             VALUES (?, ?, 'Book', 1, 'Consultation', 'telephone', 30, 15, 'fixed_one', '[1]', 'public', 'Confirmed.', ?)`,
      [id, slug, questions === null ? null : (typeof questions === 'string' ? questions : JSON.stringify(questions))]);
  };
  /** createAppt on the real pool, then every detached write settled. */
  const book = async (extra) => { const r = await apptService.createAppt(pool, { ...BASE, ...extra }); await flush(); return r; };
  const logOf = async (apptId) => {
    const rows = await q("SELECT log_data FROM log WHERE log_type = 'appt' ORDER BY log_id");
    return rows.map((r) => (typeof r.log_data === 'string' ? JSON.parse(r.log_data) : r.log_data)).filter((x) => x && x['Appt ID'] === String(apptId));
  };

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    calendarTypeService._primeCache(require('./fixtures/calendar_item_types.seed.json'));
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user, password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await build(pool, TABLES);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await dropL2a();
    await primeFirm();
  });

  beforeEach(async () => {
    for (const t of DATA) await q(`DELETE FROM \`${t}\``);
    alert.mockClear();
    domainEvents.emit.mockClear();
    hookService.executeHook.mockClear();
  });

  afterAll(async () => {
    await flush();
    calendarTypeService.invalidate();
    resetFirm();
    jest.restoreAllMocks();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    await q('DROP TRIGGER IF EXISTS l2a_probe');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  // ── the migration script ─────────────────────────────────────────────────
  describe('scripts/leadsL2aMigrate.js', () => {
    beforeEach(dropL2a);

    test('the base: appts is built with its STORED generated column, and neither L2a column', async () => {
      const gen = await q(`SELECT COLUMN_NAME AS c, EXTRA AS x FROM information_schema.COLUMNS
                            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appts' AND GENERATION_EXPRESSION <> ''`);
      expect(gen).toEqual([{ c: 'appt_end', x: 'STORED GENERATED' }]);
      expect(await l2aColumns()).toEqual([]);
    });

    test('CHECK: GO with the plan, and nothing is written', async () => {
      const r = await run(false);
      expect([r.ok, r.added]).toEqual([true, []]);
      expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/leadsL2aMigrate.js --apply');
      expect(r.said).toContain('Plan (2 statements):');
      for (const s of M.ALTERS) expect(r.said).toContain(s + ';');
      expect(await l2aColumns()).toEqual([]);
    });

    test('--apply: both columns, INSTANT, nullable json with the comments; then a second run changes nothing', async () => {
      await q(`INSERT INTO appts (appt_client_id, appt_case_id, appt_type, appt_length, appt_platform, appt_date, appt_status, appt_with, appt_note, appt_ref_id)
               VALUES (77, '', 'Consultation', 30, 'Zoom', '2026-09-10 14:00:00', 'Scheduled', 1, 'before', '')`);
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, ['booking_views.questions', 'appts.appt_intake']]);
      expect(r.line).toMatch(/^GO — migration applied\./);
      expect(await l2aColumns()).toEqual([
        { c: 'appts.appt_intake', ty: 'json', n: 'YES', d: null, cm: M.COLUMNS[1].comment },
        { c: 'booking_views.questions', ty: 'json', n: 'YES', d: null, cm: M.COLUMNS[0].comment },
      ]);
      // the row that was there reads NULL, and its generated column still computes
      const [row] = await q('SELECT appt_intake, appt_note, appt_end FROM appts');
      expect([row.appt_intake, row.appt_note]).toEqual([null, 'before']);
      expect(row.appt_end.toISOString()).toBe('2026-09-10T14:30:00.000Z');
      const again = await run(true);
      expect([again.ok, again.added]).toEqual([true, []]);
      expect(again.line).toMatch(/^GO — both columns are in place as expected; nothing to apply\./);
      const check = await run(false);
      expect([check.ok, check.added, check.said.includes('Plan (')]).toEqual([true, [], false]);
    });

    test('each ALTER is the statement the engine runs INSTANT: asked for by name, so a rebuild would be an error instead', async () => {
      for (const s of M.ALTERS) expect(s).toMatch(/, ALGORITHM=INSTANT$/);
      // the engine does refuse INSTANT where it cannot do it — the clause is a real check, not a hint
      await expect(q('ALTER TABLE appts MODIFY COLUMN appt_note varchar(900) NOT NULL, ALGORITHM=INSTANT')).rejects.toMatchObject({ code: 'ER_ALTER_OPERATION_NOT_SUPPORTED_REASON' });
    });

    test('a run that found one column there adds only the other', async () => {
      await q(M.ALTERS[0]);
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, ['appts.appt_intake']]);
      expect((await l2aColumns()).map((x) => x.c)).toEqual(['appts.appt_intake', 'booking_views.questions']);
    });

    test('a column of another shape: NO-GO before the first write — the other column is not added, this one not altered', async () => {
      await q("ALTER TABLE appts ADD COLUMN appt_intake text NULL COMMENT 'someone else'");
      for (const apply of [false, true]) {
        const r = await run(apply);
        expect([apply, r.ok, r.added]).toEqual([apply, false, []]);
        expect(r.line).toMatch(/^NO-GO — a column is there with another shape/);
        expect(await l2aColumns()).toEqual([{ c: 'appts.appt_intake', ty: 'text', n: 'YES', d: null, cm: 'someone else' }]);
      }
    });

    test('a trigger on appts (production has none): NO-GO, nothing added', async () => {
      await q('CREATE TRIGGER l2a_probe BEFORE UPDATE ON appts FOR EACH ROW SET NEW.appt_note = NEW.appt_note');
      try {
        const r = await run(true);
        expect([r.ok, r.added]).toEqual([false, []]);
        expect(r.line).toMatch(/^NO-GO — the database is not in a state this script expects/);
        expect(r.said).toContain('l2a_probe');
        expect(await l2aColumns()).toEqual([]);
      } finally {
        await q('DROP TRIGGER IF EXISTS l2a_probe');
      }
    });
  });

  // ── the columns in use ───────────────────────────────────────────────────
  describe('the columns in use', () => {
    beforeAll(async () => {
      await dropL2a();
      const r = await run(true);
      if (!r.ok) throw new Error(r.line);
    });

    describe('booking_views.questions', () => {
      test('the list the rule accepts is stored and read back equal, and loadView hands the booking the same list', async () => {
        const hostile = [
          { id: 'q_x', label: IMG, type: 'choice', required: true, options: [SCRIPT, ODD.slice(0, 60)] },
          ...ASKED,
        ];
        const ok = BQ.normalizeQuestions(hostile);
        expect(ok.ok).toBe(true);
        await seedView(7, 'bk-consult', ok.value);
        const [row] = await q('SELECT questions FROM booking_views WHERE id = 7');
        expect(typeof row.questions).toBe('object');                      // mysql2 parses a json column
        expect(sorted(row.questions)).toEqual(sorted(ok.value));
        expect(row.questions.map((x) => x.id)).toEqual(['q_x', 'q_garnish', 'q_heard', 'q_emp', 'q_more']);   // an array keeps its order
        const view = await loadView(pool, 'bk-consult');
        expect(view._questions).toEqual(ok.value);                        // the rule's own key order again
        expect(BQ.forPage(view._questions)).toEqual(ok.value);
        expect(alert).not.toHaveBeenCalled();
      });

      test('NULL — and a view from before the column was filled — asks nothing', async () => {
        await seedView(7, 'bk-consult', null);
        const view = await loadView(pool, 'bk-consult');
        expect([view._questions, BQ.forPage(view._questions)]).toEqual([null, []]);
        expect(alert).not.toHaveBeenCalled();
      });

      test('a stored value the rule refuses is ignored and alerted; the view is still served', async () => {
        await seedView(7, 'bk-consult', [{ id: 'q_a', label: 'x', type: 'number', required: false }]);
        await seedView(8, 'not-a-list', '{"id":"q_a"}');
        for (const slug of ['bk-consult', 'not-a-list']) {
          alert.mockClear();
          const view = await loadView(pool, slug);
          expect([slug, view && view.slug, view && view._questions]).toEqual([slug, slug, null]);
          expect(alert).toHaveBeenCalledTimes(1);
          expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_view_questions_invalid', severity: 'error', group_key: `booking_view_questions:${slug}` });
        }
      });

      test('the column takes only JSON: text that is not is refused by the engine, not stored', async () => {
        await expect(seedView(7, 'bk-consult', 'not json')).rejects.toMatchObject({ code: 'ER_INVALID_JSON_TEXT' });
        expect(await q('SELECT id FROM booking_views')).toEqual([]);
      });
    });

    describe('appts.appt_intake', () => {
      const VIEW = { id: 7, slug: 'bk-consult' };

      test('createAppt stores the snapshot; it reads back equal, and the re-read appointment carries it', async () => {
        const snap = BQ.snapshot(VIEW, ASKED, { q_garnish: 'yes', q_heard: 'A friend', q_emp: null, q_more: 'Two\nlines' }, { typedPhone: '3135550199' });
        const r = await book({ intake: snap, note: 'the visitor note' });
        const [row] = await q('SELECT appt_intake, appt_note, appt_view_id, appt_status FROM appts WHERE appt_id = ?', [r.appt_id]);
        expect(sorted(row.appt_intake)).toEqual(sorted(snap));
        expect(row.appt_intake.questions.map((x) => [x.id, x.answer])).toEqual([['q_garnish', 'yes'], ['q_heard', 'A friend'], ['q_emp', null], ['q_more', 'Two\nlines']]);
        expect([row.appt_note, row.appt_view_id, row.appt_status]).toEqual(['the visitor note', 7, 'Scheduled']);
        expect(sorted(r.appt.appt_intake)).toEqual(sorted(snap));         // what appt.created publishes as data
        const emitted = domainEvents.emit.mock.calls.find((c) => c[1] === 'appt.created');
        expect(sorted(emitted[2].data.appt_intake)).toEqual(sorted(snap));
        // readable by path in SQL
        const [byPath] = await q("SELECT JSON_UNQUOTE(JSON_EXTRACT(appt_intake, '$.questions[1].answer')) AS a, JSON_EXTRACT(appt_intake, '$.v') AS v FROM appts WHERE appt_id = ?", [r.appt_id]);
        expect([byPath.a, Number(byPath.v)]).toEqual(['A friend', 1]);
      });

      test('a visitor\'s words come back byte for byte: markup, quotes, backslashes, emoji, line breaks, percent signs', async () => {
        const asked = [
          { id: 'q_a', label: IMG, type: 'short_text', required: false },
          { id: 'q_b', label: SCRIPT, type: 'long_text', required: false },
          { id: 'q_c', label: 'Pick', type: 'choice', required: false, options: [SCRIPT, 'Other'] },
        ];
        const answers = { q_a: SCRIPT, q_b: ODD, q_c: SCRIPT };
        const read = BQ.readAnswers(asked, answers);
        expect(read).toEqual({ ok: true, answers });
        const snap = BQ.snapshot(VIEW, asked, read.answers, {});
        const r = await book({ intake: snap });
        const [row] = await q('SELECT appt_intake, appt_note FROM appts WHERE appt_id = ?', [r.appt_id]);
        expect(row.appt_intake.questions.map((x) => [x.label, x.answer])).toEqual([[IMG, SCRIPT], [SCRIPT, ODD], ['Pick', SCRIPT]]);
        expect(row.appt_note).toBe('');                                   // the answers are never put in the note
        const [entry] = await logOf(r.appt_id);
        expect(entry).toMatchObject({ Status: 'Created', ['Intake 1: ' + IMG]: SCRIPT, ['Intake 2: ' + SCRIPT]: ODD, 'Intake 3: Pick': SCRIPT });
      });

      test('the creation log row: one line per question, the typed number\'s line, the note its own line', async () => {
        const snap = BQ.snapshot(VIEW, ASKED, { q_garnish: 'no', q_heard: null, q_emp: 'Acme', q_more: null }, { typedPhone: '3135550199' });
        const r = await book({ intake: snap, note: 'the visitor note' });
        const entries = await logOf(r.appt_id);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toEqual({
          'Appt ID': String(r.appt_id), 'Appt Type': 'Consultation', 'Appt Time': expect.any(String), Status: 'Created', Note: 'the visitor note',
          ...BQ.logFields(snap),
        });
        expect(Object.keys(BQ.logFields(snap))).toEqual([
          'Intake 1: Are your wages being garnished?', 'Intake 2: How did you hear about us?', 'Intake 3: Employer', 'Intake 4: Anything else?', 'Phone typed',
        ]);
        expect(entries[0]['Intake 1: Are your wages being garnished?']).toBe('No');
        const [raw] = await q("SELECT log_link_type AS t, log_link_id AS i, log_extra AS x FROM log WHERE log_type = 'appt'");
        expect([raw.t, String(raw.i)]).toEqual(['contact', '77']);
        expect(typeof raw.x === 'string' ? JSON.parse(raw.x) : raw.x).toEqual({ source: 'client' });
      });

      test('a view that asks nothing, no typed number: the column stays NULL (SQL NULL, not JSON null) and the log gains no line', async () => {
        const snap = BQ.snapshot(VIEW, null, {}, {});
        expect(snap).toBeNull();
        const r = await book({ intake: snap });
        const [row] = await q('SELECT appt_intake, appt_intake IS NULL AS is_null, JSON_TYPE(appt_intake) AS jt FROM appts WHERE appt_id = ?', [r.appt_id]);
        expect([row.appt_intake, Number(row.is_null), row.jt]).toEqual([null, 1, null]);
        expect(Object.keys((await logOf(r.appt_id))[0]).sort()).toEqual(['Appt ID', 'Appt Time', 'Appt Type', 'Status']);
      });

      test('a view that asks nothing, a typed number to keep: stored with an empty question list, and its log line', async () => {
        const snap = BQ.snapshot(VIEW, null, {}, { typedPhone: '3135550199' });
        const r = await book({ intake: snap });
        const [row] = await q('SELECT appt_intake FROM appts WHERE appt_id = ?', [r.appt_id]);
        expect(sorted(row.appt_intake)).toEqual({ questions: [], typed_phone: '3135550199', v: 1, view_id: 7, view_slug: 'bk-consult' });
        expect(Object.keys((await logOf(r.appt_id))[0]).sort()).toEqual(['Appt ID', 'Appt Time', 'Appt Type', 'Phone typed', 'Status']);
      });

      test('a view that asks questions, every answer blank: the snapshot is stored all the same', async () => {
        const optional = ASKED.map((x) => ({ ...x, required: false }));
        const r = await book({ intake: BQ.snapshot(VIEW, optional, {}, {}) });
        const [row] = await q('SELECT appt_intake FROM appts WHERE appt_id = ?', [r.appt_id]);
        expect(row.appt_intake.questions.map((x) => [x.id, x.answer])).toEqual([['q_garnish', null], ['q_heard', null], ['q_emp', null], ['q_more', null]]);
      });

      test('a caller without a snapshot — staff, a reschedule successor — leaves NULL, whatever it passes that is not one', async () => {
        for (const intake of [undefined, null, 'text', 5, ['x'], true]) {
          const r = await book(intake === undefined ? {} : { intake });
          const [row] = await q('SELECT appt_intake FROM appts WHERE appt_id = ?', [r.appt_id]);
          expect([String(intake), row.appt_intake]).toEqual([String(intake), null]);
        }
        expect(await apptCount()).toBe(6);
      });

      test('one write: when the log entry fails, neither the appointment nor its answers exist', async () => {
        const snap = BQ.snapshot(VIEW, ASKED, { q_garnish: 'yes' }, {});
        const spy = jest.spyOn(logService, 'createLogEntry').mockRejectedValueOnce(new Error('log down'));
        try {
          await expect(apptService.createAppt(pool, { ...BASE, intake: snap })).rejects.toThrow('log down');
        } finally {
          spy.mockRestore();
        }
        await flush();
        expect(await apptCount()).toBe(0);
        expect(await q('SELECT log_id FROM log')).toEqual([]);
      });
    });
  });
});
