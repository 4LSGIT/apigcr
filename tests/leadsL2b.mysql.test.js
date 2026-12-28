/**
 * Leads L2b on real MySQL — the migration script, the two booking_views
 * columns, the consent block of appts.appt_intake, and what a booking writes
 * to the consent ledger through the REAL optoutService.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_leads_l2b_test): it
 * drops and rebuilds every table it touches, and sibling twins (leadsL2a,
 * optout, consentCore, phoneConsent) build the same names. Tables are lifted
 * from ref/database.sql with their key / AUTO_INCREMENT blocks
 * (tests/helpers/commsArchiveSchema.js), FK constraints left out — the consent
 * ledger (comm_consent_events, comm_consent_state, comm_topics) and
 * contact_phones with its generated phone_active_uniq and unique keys
 * included. Before the script's tests the schema is put back to "L2a has run,
 * L2b has not" whatever the dump holds: the two L2b columns dropped when
 * present, the comment of appts.appt_intake set to L2a's — so the script is
 * always proven from its real base, before and after the day its --apply
 * reaches ref/database.sql.
 *
 * Real: services/bookingConsentService.js, services/optoutService.js,
 * apptService.createAppt, logService, lib/withTransaction, lib/bookingConsent,
 * lib/bookingQuestions on a real pool; routes/booking.js's own loadView.
 * Stubbed: the sequence engine, Google Calendar, SMS / email, hooks, the event
 * emit, the alert writer and the settings read (one key, the firm's text
 * number) — none is this slice's.
 *
 * What it pins on the engine (a mocked query cannot):
 *   - scripts/leadsL2bMigrate.js: CHECK writes nothing; --apply runs all three
 *     statements with ALGORITHM=INSTANT — the comment-only MODIFY of a json
 *     column on `appts` included — and rows already there keep their values;
 *     a second run changes nothing; a part-done base is resumed; a comment
 *     that is neither L2a's nor this script's is refused with nothing changed;
 *   - booking_views.sms_consent_text: 600 characters (not bytes) round-trip;
 *     under production's relaxed sql_mode a 601st is CUT SILENTLY — the rule in
 *     lib/bookingConsent.js is the only thing that refuses it;
 *   - appts.appt_intake: the consent block is stored in the appointment's own
 *     transaction and reads back equal (keys sorted — MySQL re-orders them),
 *     hostile wording byte for byte; the creation log row gains its one line;
 *   - the ledger: a number that is not opted out gets EXACTLY ONE web_form
 *     opt-in with the evidence, and its state row; an opted-out number (by the
 *     state, or by the row flag alone) gets NO event, its state and flag are
 *     unchanged and the booker is to be told; a visitor matched by email, a
 *     number that is another contact's or nobody's active number, an unticked
 *     box and a view with no mode write nothing; the same appointment twice
 *     writes once; a later STOP still wins; and when the ledger cannot be
 *     written the appointment and its stored wording are still there.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/leadsL2b.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l2b npx jest tests/leadsL2b.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l2b_test npx jest tests/leadsL2b.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');

jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({ sms_default_from: '2485550100' })) }));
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
const settingsService = require('../services/settingsService');
const calendarTypeService = require('../services/calendarTypeService');
const apptService = require('../services/apptService');
const optout = require('../services/optoutService');
const consentService = require('../services/bookingConsentService');
const BQ = require('../lib/bookingQuestions');
const BC = require('../lib/bookingConsent');
const M = require('../scripts/leadsL2bMigrate');
const { loadView } = require('../routes/booking')._test;

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL2b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['appts', 'booking_views', 'log', 'contacts', 'users', 'hooks', 'contact_phones', 'comm_consent_events', 'comm_consent_state', 'comm_topics'];
const DATA = ['appts', 'booking_views', 'log', 'contacts', 'contact_phones', 'comm_consent_events', 'comm_consent_state'];

const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const ODD = 'O\'Brien said "no" \\ back\\\\slash \u2014 caf\u00e9 \ud83d\ude00\nsecond line\ttab %27 %3Cb%3E';
const WORDING = 'By booking you agree to get appointment texts at the number you gave.\nReply STOP to end them.';
const VIEW = { id: 7, slug: 'bk-consult', brand_id: null };
const BASE = { appt_length: 30, appt_type: 'Consultation', appt_platform: 'Zoom', appt_date: '2026-09-10 14:00', source: 'client', appt_view_id: 7 };
const AT = new Date('2026-09-01T15:04:05.678Z');
const LINE = BC.textsOffLine('2485550100');

// Contacts: 77 Pat (the booker; the number on file is PAT), 78 Sam (another contact, SAM).
const PAT = '3135550001';
const SAM = '3135550002';
const FREE = '3135550009';        // nobody's number

/** Key order is MySQL's to choose: compare with every object's keys sorted. */
const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
  : (v && typeof v === 'object') ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const flush = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };

d('leads L2b on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const withConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  const l2bColumns = async () => (await q(
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c, COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLLATION_NAME AS co, COLUMN_COMMENT AS cm
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
        AND ((TABLE_NAME = 'booking_views' AND COLUMN_NAME IN ('sms_consent_mode', 'sms_consent_text')) OR (TABLE_NAME = 'appts' AND COLUMN_NAME = 'appt_intake'))
      ORDER BY 1`));
  /** The script's base: L2a has run, L2b has not. */
  const toAfterL2a = async () => {
    for (const { c } of await l2bColumns()) {
      const [t, n] = c.split('.');
      if (t === 'booking_views') await q(`ALTER TABLE \`${t}\` DROP COLUMN \`${n}\``);
    }
    await q('ALTER TABLE appts MODIFY COLUMN appt_intake json DEFAULT NULL COMMENT ?', [M.L2A_INTAKE_COMMENT]);
  };
  const AFTER_L2A = [{ c: 'appts.appt_intake', ty: 'json', n: 'YES', d: null, co: null, cm: M.L2A_INTAKE_COMMENT }];
  const DONE = [
    { c: 'appts.appt_intake', ty: 'json', n: 'YES', d: null, co: null, cm: M.COLUMNS[2].comment },
    { c: 'booking_views.sms_consent_mode', ty: 'varchar(12)', n: 'YES', d: null, co: 'utf8mb4_general_ci', cm: M.COLUMNS[0].comment },
    { c: 'booking_views.sms_consent_text', ty: 'varchar(600)', n: 'YES', d: null, co: 'utf8mb4_general_ci', cm: M.COLUMNS[1].comment },
  ];
  const run = async (apply) => { const said = []; const r = await withConn((c) => M.run(c, { apply, say: (x) => said.push(String(x)) })); return { ...r, said: said.join('\n') }; };
  const seedView = async (id, slug, mode, text) => {
    await q(`INSERT INTO booking_views (id, slug, title, active, appt_type, platform, appt_length, granularity_min, provider_mode, provider_ids, identity_mode, confirm_template, sms_consent_mode, sms_consent_text)
             VALUES (?, ?, 'Book', 1, 'Consultation', 'telephone', 30, 15, 'fixed_one', '[1]', 'public', 'Confirmed.', ?, ?)`, [id, slug, mode, text]);
  };
  const seedPeople = async () => {
    await q(`INSERT INTO contacts (contact_id, contact_name, contact_fname, contact_lname, contact_phone, contact_email) VALUES
      (77, 'Pat Visitor', 'Pat', 'Visitor', '${PAT}', 'pat@example.test'), (78, 'Sam Other', 'Sam', 'Other', '${SAM}', 'sam@example.test')`);
    await q(`INSERT INTO contact_phones (id, contact_id, phone, is_primary) VALUES (1, 77, '${PAT}', 1), (2, 78, '${SAM}', 1)`);
  };
  const events = () => q('SELECT id, channel, destination, scope, action, source, provider_event_id, occurred_at, contact_id, line_number, send_ref, evidence, actor_user_id FROM comm_consent_events ORDER BY id');
  const states = () => q('SELECT channel, destination, scope, state, occurred_at, last_event_id FROM comm_consent_state ORDER BY destination, scope');
  const flags = async () => Object.fromEntries((await q('SELECT id, sms_optout FROM contact_phones ORDER BY id')).map((r) => [r.id, Number(r.sms_optout)]));
  /** A real STOP: the person's own keyword, through the one writer. */
  const stop = (number, at = new Date('2026-08-01T00:00:00.000Z'), id = 'stop-' + number) => withTransaction(pool, (conn) => optout.recordConsent(conn, {
    channel: 'sms', destination: number, scope: 'all', action: 'opt_out', source: 'sms_keyword', providerEventId: id, occurredAt: at, evidence: { keyword: 'STOP' },
  }), { retries: 0 });
  const consentOf = (mode = 'required', extra = {}) => BC.evidence(BC.normalize(mode, extra.text || WORDING), { ticked: true, viewId: 7, host: 'book.example.test', ip: '203.0.113.9', userAgent: 'UA/1', at: AT, ...extra });
  /** createAppt on the real pool (the booking's snapshot stored), every detached write settled; then the service. */
  const book = async ({ consent = consentOf(), contactId = 77, matchedBy = 'phone', phoneTyped = PAT, typedPhone = null } = {}) => {
    const intake = BQ.snapshot(VIEW, null, {}, { typedPhone, consent });
    const r = await apptService.createAppt(pool, { ...BASE, contact_id: contactId, intake });
    await flush();
    const res = await consentService.afterBooking(pool, { view: VIEW, intake, apptId: r.appt_id, contactId, matchedBy, phoneTyped });
    await flush();
    return { apptId: r.appt_id, intake, res };
  };
  const alertsOf = (kind) => alert.mock.calls.map((c) => c[1]).filter((a) => a.kind === kind);
  const apptRow = async (id) => (await q('SELECT appt_id, appt_status, appt_intake FROM appts WHERE appt_id = ?', [id]))[0];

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
    await q('SET FOREIGN_KEY_CHECKS = 0');
    await q('DROP TABLE IF EXISTS comm_consent_events_away');
    await build(pool, TABLES);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await toAfterL2a();
    await primeFirm();
  });

  beforeEach(async () => {
    for (const t of DATA) await q(`DELETE FROM \`${t}\``);
    alert.mockClear();
    settingsService.getSettings.mockClear();
  });

  afterAll(async () => {
    await flush();
    calendarTypeService.invalidate();
    resetFirm();
    jest.restoreAllMocks();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...TABLES, 'comm_consent_events_away']) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  // ── the migration script ─────────────────────────────────────────────────
  describe('scripts/leadsL2bMigrate.js', () => {
    beforeEach(toAfterL2a);

    test('the base: appt_intake as L2a made it, neither L2b column, and appts keeps its STORED generated column', async () => {
      expect(await l2bColumns()).toEqual(AFTER_L2A);
      const gen = await q(`SELECT COLUMN_NAME AS c, EXTRA AS x FROM information_schema.COLUMNS
                            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appts' AND GENERATION_EXPRESSION <> ''`);
      expect(gen).toEqual([{ c: 'appt_end', x: 'STORED GENERATED' }]);
    });

    test('CHECK: GO with the plan of three, and nothing is written', async () => {
      const r = await run(false);
      expect([r.ok, r.added]).toEqual([true, []]);
      expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/leadsL2bMigrate.js --apply');
      expect(r.said).toContain('Plan (3 statements):');
      for (const s of M.ALTERS) expect(r.said).toContain(s + ';');
      expect(await l2bColumns()).toEqual(AFTER_L2A);
    });

    test('--apply: all three run INSTANT and read back as written; rows already there keep their values; a second run changes nothing', async () => {
      const kept = { v: 1, view_id: 7, view_slug: 'bk-consult', questions: [{ id: 'q', label: ODD, type: 'short_text', required: false, answer: SCRIPT }] };
      await q(`INSERT INTO appts (appt_client_id, appt_case_id, appt_type, appt_length, appt_platform, appt_date, appt_status, appt_with, appt_note, appt_ref_id, appt_intake)
               VALUES (77, '', 'Consultation', 30, 'Zoom', '2026-09-10 14:00:00', 'Scheduled', 1, 'before', '', ?)`, [JSON.stringify(kept)]);
      await q(`INSERT INTO booking_views (id, slug, title, active, appt_type, platform, appt_length, granularity_min, provider_mode, provider_ids, identity_mode, confirm_template)
               VALUES (7, 'bk-consult', 'Book', 1, 'Consultation', 'telephone', 30, 15, 'fixed_one', '[1]', 'public', 'Confirmed.')`);
      const versions = async () => Number((await q("SELECT TOTAL_ROW_VERSIONS AS n FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/appts')"))[0].n);
      const before = await versions();
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, ['booking_views.sms_consent_mode', 'booking_views.sms_consent_text', 'appts.appt_intake']]);
      expect(r.line).toBe('GO — migration applied. Next: land + deploy leads L2b (any commit regenerates ref/database.sql).');
      expect(await l2bColumns()).toEqual(DONE);
      // the comment-only MODIFY touched no row and made no new row version of appts
      expect(await versions()).toBe(before);
      const [row] = await q('SELECT appt_intake, appt_note, appt_end FROM appts');
      expect([sorted(row.appt_intake), row.appt_note]).toEqual([sorted(kept), 'before']);
      expect(row.appt_end.toISOString()).toBe('2026-09-10T14:30:00.000Z');
      expect(await q('SELECT slug, sms_consent_mode, sms_consent_text FROM booking_views')).toEqual([{ slug: 'bk-consult', sms_consent_mode: null, sms_consent_text: null }]);
      const again = await run(true);
      expect([again.ok, again.added]).toEqual([true, []]);
      expect(again.line).toBe('GO — both columns and the comment are in place as expected; nothing to apply. Next: land + deploy leads L2b.');
      const check = await run(false);
      expect([check.ok, check.added, check.said.includes('Plan (')]).toEqual([true, [], false]);
      expect(await l2bColumns()).toEqual(DONE);
    });

    test('INSTANT is asked for by name, and the engine does refuse it where it cannot: a MODIFY that changes more than the comment', async () => {
      for (const s of M.ALTERS) expect(s).toMatch(/, ALGORITHM=INSTANT$/);
      await expect(q("ALTER TABLE appts MODIFY COLUMN appt_intake text NULL COMMENT 'x', ALGORITHM=INSTANT")).rejects.toMatchObject({ code: 'ER_ALTER_OPERATION_NOT_SUPPORTED_REASON' });
      expect(await l2bColumns()).toEqual(AFTER_L2A);
    });

    test('a part-done base is resumed: one column there, then the comment there', async () => {
      await q(M.ALTERS[1]);
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, ['booking_views.sms_consent_mode', 'appts.appt_intake']]);
      expect(sorted(await l2bColumns())).toEqual(sorted(DONE));
      await toAfterL2a();
      await q(M.ALTERS[2]);
      const s = await run(true);
      expect([s.ok, s.added]).toEqual([true, ['booking_views.sms_consent_mode', 'booking_views.sms_consent_text']]);
      expect(await l2bColumns()).toEqual(DONE);
    });

    test('appt_intake with a comment that is neither L2a\'s nor this script\'s: NO-GO before the first write, in CHECK and --apply', async () => {
      await q("ALTER TABLE appts MODIFY COLUMN appt_intake json DEFAULT NULL COMMENT 'edited by hand'");
      for (const apply of [false, true]) {
        const r = await run(apply);
        expect([apply, r.ok, r.added]).toEqual([apply, false, []]);
        expect(r.line).toBe('NO-GO — a column is not as this script expects (above); it alters nothing it did not expect. Nothing was changed.');
        expect(r.said).toContain('appts.appt_intake has another comment');
        expect(await l2bColumns()).toEqual([{ ...AFTER_L2A[0], cm: 'edited by hand' }]);
      }
    });

    test('a column of another shape: NO-GO, the others not added', async () => {
      await q("ALTER TABLE booking_views ADD COLUMN sms_consent_text text NULL COMMENT 'someone else'");
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([false, []]);
      expect(r.said).toContain('booking_views.sms_consent_text is text, not varchar(600)');
      expect((await l2bColumns()).map((x) => [x.c, x.ty])).toEqual([['appts.appt_intake', 'json'], ['booking_views.sms_consent_text', 'text']]);
      expect((await l2bColumns())[0].cm).toBe(M.L2A_INTAKE_COMMENT);
    });
  });

  // ── the columns and the ledger in use ────────────────────────────────────
  describe('in use', () => {
    beforeAll(async () => {
      await toAfterL2a();
      const r = await run(true);
      if (!r.ok) throw new Error(r.line);
    });

    describe('booking_views.sms_consent_mode / sms_consent_text', () => {
      test('the pair the rule accepts is stored and read back, and loadView hands the booking the same pair', async () => {
        for (const [id, mode, text] of [[7, 'required', WORDING], [8, 'notice', IMG + '\n' + SCRIPT + '\n' + ODD]]) {
          const ok = BC.normalize(mode, text);
          expect(ok.ok).toBe(true);
          await seedView(id, 'v' + id, ok.mode, ok.text);
          const [row] = await q('SELECT sms_consent_mode AS m, sms_consent_text AS t FROM booking_views WHERE id = ?', [id]);
          expect([row.m, row.t]).toEqual([mode, text]);
          const view = await loadView(pool, 'v' + id);
          expect(view._consent).toEqual({ ok: true, mode, text });
          expect(BC.forPage(view._consent)).toEqual({ mode, text });
        }
        expect(alert).not.toHaveBeenCalled();
      });

      test('NULL — a view nobody set — shows nothing; wording kept while the mode is off shows nothing either', async () => {
        await seedView(7, 'off', null, null);
        await seedView(8, 'kept', null, WORDING);
        for (const slug of ['off', 'kept']) {
          const view = await loadView(pool, slug);
          expect([slug, view._consent.mode, BC.forPage(view._consent)]).toEqual([slug, null, null]);
        }
        expect(alert).not.toHaveBeenCalled();
      });

      test('a stored pair the rule refuses shows nothing and is alerted; the view is still served', async () => {
        await seedView(7, 'bad-mode', 'optional', WORDING);
        await seedView(8, 'no-text', 'required', null);
        await seedView(9, 'blank-text', 'notice', '   ');
        for (const slug of ['bad-mode', 'no-text', 'blank-text']) {
          alert.mockClear();
          const view = await loadView(pool, slug);
          expect([slug, view && view.slug, view && BC.forPage(view._consent)]).toEqual([slug, slug, null]);
          expect(alert).toHaveBeenCalledTimes(1);
          expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_view_consent_invalid', severity: 'error', group_key: `booking_view_consent:${slug}` });
        }
      });

      test('600 characters — not bytes — fit; under production\'s sql_mode a 601st is cut SILENTLY, so only the app\'s rule refuses it', async () => {
        const full = '\u00e9'.repeat(300) + '\u2014'.repeat(300);              // 600 characters, 1,500 bytes
        expect(BC.normalize('notice', full)).toMatchObject({ ok: true, text: full });
        await seedView(7, 'full', 'notice', full);
        expect((await q('SELECT sms_consent_text AS t FROM booking_views WHERE id = 7'))[0].t).toBe(full);
        const over = 'x'.repeat(600) + 'Y';
        expect(BC.normalize('notice', over).ok).toBe(false);
        await seedView(8, 'over', 'notice', over);                            // what a writer that skipped the rule would do
        const stored = (await q('SELECT sms_consent_text AS t FROM booking_views WHERE id = 8'))[0].t;
        expect([stored.length, stored.endsWith('Y')]).toEqual([600, false]);
        // the mode column the same: 12 characters, a 13th dropped
        await seedView(9, 'long-mode', 'required_plus', WORDING);
        expect((await q('SELECT sms_consent_mode AS m FROM booking_views WHERE id = 9'))[0].m).toBe('required_plu');
      });
    });

    describe('appts.appt_intake — the consent block', () => {
      beforeEach(seedPeople);

      test('stored with the appointment, read back equal; the log row gains its one line and never the address', async () => {
        const { apptId, intake } = await book();
        expect(Object.keys(intake)).toEqual(['v', 'view_id', 'view_slug', 'questions', 'consent']);
        const row = await apptRow(apptId);
        expect(sorted(row.appt_intake)).toEqual(sorted(intake));
        expect(sorted(row.appt_intake.consent)).toEqual(sorted({
          mode: 'required', text: WORDING, ticked: true, view_id: 7, host: 'book.example.test', ip: '203.0.113.9', user_agent: 'UA/1', at: '2026-09-01T15:04:05.678Z',
        }));
        const [byPath] = await q("SELECT JSON_UNQUOTE(JSON_EXTRACT(appt_intake, '$.consent.text')) AS t, JSON_EXTRACT(appt_intake, '$.consent.ticked') AS k FROM appts WHERE appt_id = ?", [apptId]);
        expect([byPath.t, String(byPath.k)]).toEqual([WORDING, 'true']);
        const logs = (await q("SELECT log_data FROM log WHERE log_type = 'appt'")).map((r) => (typeof r.log_data === 'string' ? JSON.parse(r.log_data) : r.log_data));
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ 'Appt ID': String(apptId), Status: 'Created', ...BC.logLine(intake) });
        expect(Object.keys(BC.logLine(intake))).toEqual(['Text consent']);
        expect(JSON.stringify(logs[0])).not.toContain('203.0.113.9');
      });

      test('hostile wording comes back byte for byte', async () => {
        const text = IMG + '\n' + SCRIPT + '\n' + ODD;
        const { apptId } = await book({ consent: consentOf('notice', { text }) });
        const row = await apptRow(apptId);
        expect(row.appt_intake.consent.text).toBe(text);
        expect('ticked' in row.appt_intake.consent).toBe(false);
        expect((await events())[0].evidence.wording).toBe(text);
      });

      test('no mode, no questions, no typed number: SQL NULL, as before L2b', async () => {
        const { apptId, intake } = await book({ consent: null });
        expect(intake).toBeNull();
        const [row] = await q('SELECT appt_intake IS NULL AS is_null FROM appts WHERE appt_id = ?', [apptId]);
        expect(Number(row.is_null)).toBe(1);
      });
    });

    describe('the ledger — real optoutService', () => {
      beforeEach(seedPeople);

      test('a number that is not opted out: EXACTLY ONE web_form opt-in with the evidence, and its state row', async () => {
        const { apptId, res } = await book();
        expect(res).toEqual({ textsOff: false, line: null, recorded: true, reason: null });
        const ev = await events();
        expect(ev).toHaveLength(1);
        expect({ ...ev[0], evidence: sorted(ev[0].evidence) }).toEqual({
          id: ev[0].id, channel: 'sms', destination: PAT, scope: 'all', action: 'opt_in', source: 'web_form',
          provider_event_id: `booking:appt:${apptId}`, occurred_at: AT, contact_id: 77, line_number: null, send_ref: null, actor_user_id: null,
          evidence: sorted({
            via: 'booking_page', appt_id: apptId, view_id: 7, view_slug: 'bk-consult', mode: 'required', wording: WORDING, ticked: true,
            host: 'book.example.test', ip: '203.0.113.9', user_agent: 'UA/1',
          }),
        });
        expect(await states()).toEqual([{ channel: 'sms', destination: PAT, scope: 'all', state: 'opted_in', occurred_at: AT, last_event_id: ev[0].id }]);
        expect(await flags()).toEqual({ 1: 0, 2: 0 });
        expect(await optout.findOptedOut(pool, 'sms', [PAT])).toEqual([]);
        expect(alert).not.toHaveBeenCalled();
      });

      test('a notice records the same event, with no tick in the evidence', async () => {
        const { res } = await book({ consent: consentOf('notice') });
        expect(res.recorded).toBe(true);
        const ev = await events();
        expect(ev).toHaveLength(1);
        expect([ev[0].evidence.mode, 'ticked' in ev[0].evidence, ev[0].action, ev[0].source]).toEqual(['notice', false, 'opt_in', 'web_form']);
      });

      test('a contact just made, and a saved-details link: the number is the contact\'s own', async () => {
        const a = await book({ matchedBy: 'created' });
        const b = await book({ matchedBy: 'token', phoneTyped: null });
        expect([a.res.recorded, b.res.recorded]).toEqual([true, true]);
        const ev = await events();
        expect(ev.map((e) => [e.destination, e.provider_event_id])).toEqual([[PAT, `booking:appt:${a.apptId}`], [PAT, `booking:appt:${b.apptId}`]]);
        expect((await states())[0].last_event_id).toBe(ev[1].id);
      });

      test('the same appointment twice — a retried request, two at once: one event', async () => {
        const { apptId, intake } = await book();
        const again = await Promise.all([1, 2, 3].map(() => consentService.afterBooking(pool, { view: VIEW, intake, apptId, contactId: 77, matchedBy: 'phone', phoneTyped: PAT })));
        expect(again.map((r) => [r.recorded, r.reason, r.textsOff])).toEqual([[false, 'duplicate', false], [false, 'duplicate', false], [false, 'duplicate', false]]);
        expect(await events()).toHaveLength(1);
        // and two first writes racing for one appointment
        await q('DELETE FROM comm_consent_events'); await q('DELETE FROM comm_consent_state');
        const race = await Promise.all([1, 2].map(() => consentService.afterBooking(pool, { view: VIEW, intake, apptId, contactId: 77, matchedBy: 'phone', phoneTyped: PAT })));
        expect(race.map((r) => r.recorded).sort()).toEqual([false, true]);
        expect(await events()).toHaveLength(1);
        expect(alert).not.toHaveBeenCalled();
      });

      test('OPTED OUT by the person\'s STOP: NO new event, the state and the flag unchanged, the booker is to be told, one warning alert — and the appointment is made', async () => {
        await stop(PAT);
        const before = { ev: await events(), st: await states(), fl: await flags() };
        expect([before.ev.length, before.st[0].state, before.fl]).toEqual([1, 'opted_out', { 1: 1, 2: 0 }]);
        const { apptId, res } = await book();
        expect(res).toEqual({ textsOff: true, line: LINE, recorded: false, reason: 'opted_out' });
        expect(await events()).toEqual(before.ev);
        expect(await states()).toEqual(before.st);
        expect(await flags()).toEqual(before.fl);
        expect((await optout.findOptedOut(pool, 'sms', [PAT])).length).toBe(1);
        const row = await apptRow(apptId);
        expect([row.appt_status, row.appt_intake.consent.text]).toEqual(['Scheduled', WORDING]);   // the wording shown is kept all the same
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alertsOf('booking_texts_off')[0]).toMatchObject({ severity: 'warning', group_key: 'booking_texts_off:77', context: { appt_id: apptId, contact_id: 77, slug: 'bk-consult' } });
        expect(alertsOf('booking_texts_off')[0].message).toContain('NO opt-in was written: a public form never undoes an opt-out');
      });

      test('opted out by the row flag alone (a number from before the ledger): the same — nothing written, the flag stays 1', async () => {
        await q('UPDATE contact_phones SET sms_optout = 1 WHERE id = 1');
        const { res } = await book({ consent: consentOf('notice') });
        expect([res.textsOff, res.recorded, res.reason, res.line]).toEqual([true, false, 'opted_out', LINE]);
        expect([await events(), await states(), await flags()]).toEqual([[], [], { 1: 1, 2: 0 }]);
        expect(alertsOf('booking_texts_off')).toHaveLength(1);
      });

      test('opted out in the state while the active row\'s flag reads 0 (a row added since): the state alone is enough', async () => {
        await stop(PAT);
        await q('UPDATE contact_phones SET sms_optout = 0 WHERE id = 1');
        const before = { ev: await events(), st: await states() };
        const { res } = await book();
        expect([res.textsOff, res.recorded, res.reason]).toEqual([true, false, 'opted_out']);
        expect([await events(), await states(), await flags()]).toEqual([before.ev, before.st, { 1: 0, 2: 0 }]);
      });

      test('a second number of the contact\'s own: its consent is recorded for IT; opted out, the booker is told though the main number is fine', async () => {
        await q("INSERT INTO contact_phones (id, contact_id, phone, is_primary) VALUES (5, 77, ?, 0)", [FREE]);
        const ok = await book({ phoneTyped: FREE });
        expect([ok.res.recorded, ok.res.textsOff]).toEqual([true, false]);
        expect((await events()).map((e) => [e.destination, e.evidence.appt_id])).toEqual([[FREE, ok.apptId]]);
        await stop(FREE, new Date('2026-09-02T00:00:00.000Z'));
        const off = await book({ phoneTyped: FREE });
        expect([off.res.recorded, off.res.reason, off.res.textsOff, off.res.line]).toEqual([false, 'opted_out', true, LINE]);
        // and with no mode on the view the booker is told all the same: the number they gave is opted out
        alert.mockClear();
        const plain = await book({ consent: null, phoneTyped: FREE });
        expect([plain.res.textsOff, alert.mock.calls.length]).toEqual([true, 1]);
      });

      test('a view with no mode writes nothing — and still says texts are off for an opted-out number (any view)', async () => {
        const fine = await book({ consent: null });
        expect(fine.res).toEqual({ textsOff: false, line: null, recorded: false, reason: null });
        expect([await events(), await states()]).toEqual([[], []]);
        expect(alert).not.toHaveBeenCalled();
        await stop(PAT);
        const off = await book({ consent: null });
        expect(off.res).toEqual({ textsOff: true, line: LINE, recorded: false, reason: null });
        expect((await events()).map((e) => e.source)).toEqual(['sms_keyword']);
        expect(alertsOf('booking_texts_off')[0].message).toContain('Reach them by phone or email.');
      });

      test('matched by EMAIL with another number typed: no event for either number; the typed one is kept on the appointment only', async () => {
        const { apptId, res } = await book({ matchedBy: 'email', phoneTyped: FREE, typedPhone: FREE });
        expect(res).toEqual({ textsOff: false, line: null, recorded: false, reason: 'matched_by_email' });
        expect([await events(), await states()]).toEqual([[], []]);
        expect((await apptRow(apptId)).appt_intake.typed_phone).toBe(FREE);
        expect(alert).not.toHaveBeenCalled();
        // the typed number being SAM's, or an opted-out one, changes nothing: it is not read at all
        await stop(SAM);
        const sam = await book({ matchedBy: 'email', phoneTyped: SAM, typedPhone: SAM });
        expect([sam.res.textsOff, sam.res.recorded, sam.res.reason]).toEqual([false, false, 'matched_by_email']);
        expect((await events()).map((e) => [e.source, e.destination])).toEqual([['sms_keyword', SAM]]);
        // …while the contact's own number being opted out is said
        await stop(PAT);
        const off = await book({ matchedBy: 'email', phoneTyped: FREE, typedPhone: FREE });
        expect([off.res.textsOff, off.res.recorded, off.res.reason]).toEqual([true, false, 'matched_by_email']);
        expect((await events()).map((e) => e.source)).toEqual(['sms_keyword', 'sms_keyword']);
      });

      test('a number that is not this contact\'s ACTIVE number — another contact\'s, nobody\'s, an ended row: nothing written', async () => {
        const other = await book({ phoneTyped: SAM });
        expect([other.res.recorded, other.res.reason, other.res.textsOff]).toEqual([false, 'not_contacts_number', false]);
        const none = await book({ phoneTyped: FREE });
        expect([none.res.recorded, none.res.reason]).toEqual([false, 'not_contacts_number']);
        await q("UPDATE contact_phones SET end_date = '2026-01-01' WHERE id = 1");
        const ended = await book();
        expect([ended.res.recorded, ended.res.reason]).toEqual([false, 'not_contacts_number']);
        expect([await events(), await states()]).toEqual([[], []]);
        expect(alert).not.toHaveBeenCalled();
      });

      test('an ENDED opted-out row of someone else does not block the active owner of the number', async () => {
        await q("INSERT INTO contact_phones (id, contact_id, phone, is_primary, sms_optout, end_date) VALUES (9, 78, ?, 0, 1, '2025-01-01')", [PAT]);
        const { res } = await book();
        expect([res.recorded, res.textsOff]).toEqual([true, false]);
        expect(await flags()).toEqual({ 1: 0, 2: 0, 9: 1 });
      });

      test('a required box that was not ticked writes nothing (the route refuses it before a booking; this is the second lock)', async () => {
        const { res } = await book({ consent: consentOf('required', { ticked: false }) });
        expect([res.recorded, res.reason, res.textsOff]).toEqual([false, 'not_ticked', false]);
        expect(await events()).toEqual([]);
      });

      test('a STOP after the booking still wins: the opt-in is no shield', async () => {
        await book();
        expect((await states())[0].state).toBe('opted_in');
        await stop(PAT, new Date('2026-09-02T00:00:00.000Z'));
        expect([(await states())[0].state, await flags()]).toEqual(['opted_out', { 1: 1, 2: 0 }]);
        const next = await book();
        expect([next.res.textsOff, next.res.recorded]).toEqual([true, false]);
        expect((await events()).map((e) => e.source)).toEqual(['web_form', 'sms_keyword']);
      });

      test('the number\'s row is LOCKED before anything is decided: a STOP in flight is waited for, and then it is not overridden', async () => {
        const stopper = await pool.getConnection();
        let pending;
        try {
          await stopper.beginTransaction();
          const [[held]] = await stopper.query('SELECT id FROM contact_phones WHERE phone_active_uniq = ? FOR UPDATE', [PAT]);
          const intake = BQ.snapshot(VIEW, null, {}, { consent: consentOf() });
          const r = await apptService.createAppt(pool, { ...BASE, contact_id: 77, intake });
          await flush();
          let settled = false;
          pending = consentService.afterBooking(pool, { view: VIEW, intake, apptId: r.appt_id, contactId: 77, matchedBy: 'phone', phoneTyped: PAT }).then((x) => { settled = true; return x; });
          await new Promise((res) => setTimeout(res, 400));
          expect(settled).toBe(false);                                    // it waits on the row; it has decided nothing
          expect(await events()).toEqual([]);
          // the STOP — LATER than the time the wording was shown — commits while the booking waits
          await optout.recordConsent(stopper, { channel: 'sms', destination: PAT, scope: 'all', action: 'opt_out', source: 'sms_keyword',
            providerEventId: 'stop-in-flight', occurredAt: new Date('2026-09-01T15:04:06.000Z'), rowId: held.id, evidence: { keyword: 'STOP' } });
          await stopper.commit();
        } catch (err) {
          await stopper.rollback().catch(() => {});
          throw err;
        } finally {
          stopper.release();
        }
        let timer;
        const res = await Promise.race([pending, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('afterBooking never returned')), 8000); })]).finally(() => clearTimeout(timer));
        expect([res.textsOff, res.recorded, res.reason]).toEqual([true, false, 'opted_out']);
        expect((await events()).map((e) => [e.source, e.action])).toEqual([['sms_keyword', 'opt_out']]);
        expect([(await states())[0].state, await flags()]).toEqual(['opted_out', { 1: 1, 2: 0 }]);
      });

      test('a deadlock on the ledger write is tried once more, and the event is written once', async () => {
        const dead = Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { code: 'ER_LOCK_DEADLOCK' });
        const spy = jest.spyOn(optout, 'recordConsent').mockImplementationOnce(async () => { throw dead; });
        let out;
        try {
          out = await book();
          expect(spy).toHaveBeenCalledTimes(2);
        } finally {
          spy.mockRestore();
        }
        expect(out.res).toEqual({ textsOff: false, line: null, recorded: true, reason: null });
        expect(await events()).toHaveLength(1);
        expect(alert).not.toHaveBeenCalled();
        // a second deadlock in a row is the write's failure: the booking stands, the alert says so
        const twice = jest.spyOn(optout, 'recordConsent').mockImplementation(async () => { throw dead; });
        let again;
        try {
          again = await book();
          expect(twice).toHaveBeenCalledTimes(2);
        } finally {
          twice.mockRestore();
        }
        expect([again.res.recorded, again.res.reason, (await apptRow(again.apptId)).appt_status]).toEqual([false, 'failed', 'Scheduled']);
        expect(alertsOf('booking_consent_ledger_failed')).toHaveLength(1);
        expect(await events()).toHaveLength(1);
      });

      test('the line names the BRAND\'s text number when the view has a brand; "our office number" when none can be read', async () => {
        const brandService = require('../services/brandService');
        await stop(PAT);
        const spy = jest.spyOn(brandService, 'sendersFor').mockImplementation(async () => ({ sms_from: '2487832000' }));
        const intake = BQ.snapshot(VIEW, null, {}, { consent: consentOf() });
        try {
          const res = await consentService.afterBooking(pool, { view: { ...VIEW, brand_id: 3 }, intake, apptId: 501, contactId: 77, matchedBy: 'phone', phoneTyped: PAT });
          expect(spy.mock.calls.map((c) => c[1])).toEqual([{ brandId: 3, email: false }]);
          expect(res.line).toBe(BC.textsOffLine('2487832000'));
          expect(res.line).toContain('text START to (248) 783-2000.');
          spy.mockImplementation(async () => { throw new Error('brands down'); });
          const none = await consentService.afterBooking(pool, { view: { ...VIEW, brand_id: 3 }, intake, apptId: 502, contactId: 77, matchedBy: 'phone', phoneTyped: PAT });
          expect([none.textsOff, none.line]).toEqual([true, BC.textsOffLine(null)]);
          expect(none.line).toContain('text START to our office number.');
        } finally {
          spy.mockRestore();
        }
        // no brand on the view: the firm's own (the settings read)
        const firm = await consentService.afterBooking(pool, { view: VIEW, intake, apptId: 503, contactId: 77, matchedBy: 'phone', phoneTyped: PAT });
        expect(firm.line).toBe(LINE);
        expect(settingsService.getSettings.mock.calls.map((c) => c[1])).toEqual([['sms_default_from']]);
      });

      test('the ledger cannot be written: the appointment and its stored wording are there, nothing half-written, an error alert', async () => {
        await q('RENAME TABLE comm_consent_events TO comm_consent_events_away');
        let out;
        try {
          out = await book();
        } finally {
          await q('RENAME TABLE comm_consent_events_away TO comm_consent_events');
        }
        expect(out.res).toEqual({ textsOff: false, line: null, recorded: false, reason: 'failed' });
        const row = await apptRow(out.apptId);
        expect([row.appt_status, row.appt_intake.consent.text, row.appt_intake.consent.ticked]).toEqual(['Scheduled', WORDING, true]);
        expect([await events(), await states(), await flags()]).toEqual([[], [], { 1: 0, 2: 0 }]);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alertsOf('booking_consent_ledger_failed')[0]).toMatchObject({ severity: 'error', group_key: 'booking_consent:bk-consult', context: { appt_id: out.apptId, contact_id: 77 } });
        // the pool is whole afterwards: the next booking records
        const next = await book();
        expect(next.res.recorded).toBe(true);
      });

      test('the opted-out check itself cannot be read: the booking stands, nothing is said, a warning alert', async () => {
        await q('RENAME TABLE contacts TO contacts_away');
        let res;
        try {
          res = await consentService.afterBooking(pool, { view: VIEW, intake: BQ.snapshot(VIEW, null, {}, { consent: consentOf() }), apptId: 1, contactId: 77, matchedBy: 'phone', phoneTyped: PAT });
        } finally {
          await q('RENAME TABLE contacts_away TO contacts');
        }
        expect(res).toEqual({ textsOff: false, line: null, recorded: false, reason: null });
        expect(await events()).toEqual([]);
        expect(alertsOf('booking_consent_check_failed')[0]).toMatchObject({ severity: 'warning', group_key: 'booking_consent:bk-consult' });
      });
    });
  });
});
