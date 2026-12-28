/**
 * Leads L1c on real MySQL — a booking joins an open lead of ITS VIEW'S TYPE
 * only, a case the booking creates carries the view's brand, and the comment
 * on cases.brand_id that says so.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (e.g. yc_leads_l1c_test):
 * it drops and rebuilds every table it touches, and sibling twins (leadsL1b
 * above all) build the same names. Tables are lifted from ref/database.sql
 * with their key / AUTO_INCREMENT blocks (tests/helpers/commsArchiveSchema.js),
 * FK constraints and triggers left out. The comment on cases.brand_id is set
 * to the pre-L1c text before the script's tests, whatever the dump holds, so
 * the suite proves the script on the comment it will meet in production.
 *
 * Real intakeService, caseService, caseTypeVocab and brandService on a real
 * pool; routes/booking.js's own bookingCase. Stubbed: the event emit, the
 * alert writer and the detached Dropbox folder call — none is this slice's.
 *
 * What it pins on the engine (a mocked query cannot):
 *   - the type predicate: a lead of the view's type is joined; a lead of
 *     another type, and a lead with NO type, are not — a new case of the
 *     view's type is opened and the other lead is untouched;
 *   - it is in the statement, not a filter on its one row: an OLDER lead of
 *     the type is joined when a NEWER lead of another type stands before it;
 *   - cases.case_type's collation: letter case and trailing spaces ignored;
 *   - the lookup with NO type — the intake_case internal function's call — is
 *     still cross-type and still returns the newest lead of any type;
 *   - a type sent as an array / number never narrows (and never reads as 0);
 *   - the brand: a created case stores the view's brand; a joined lead keeps
 *     its own (one it has, and none); a retired and an unknown brand give an
 *     unbranded case and one warning, the booking not refused; a brand in the
 *     BODY of intakeCase stores nothing;
 *   - scripts/leadsL1cCaseBrandComment.js: CHECK writes nothing, --apply
 *     changes the comment and only the comment, a second run changes nothing,
 *     an unknown comment and a column of another shape are refused untouched.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/leadsL1c.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l1c npx jest tests/leadsL1c.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l1c_test npx jest tests/leadsL1c.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(() => Promise.resolve()) }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const domainEvents = require('../lib/domainEvents');
const { alert } = require('../lib/alerting');
const fieldDefs = require('../services/fieldDefService');
const caseService = require('../services/caseService');
const brandService = require('../services/brandService');
const intakeService = require('../services/intakeService');
const C = require('../scripts/leadsL1cCaseBrandComment');
const { bookingCase } = require('../routes/booking')._test;

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL1c.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['cases', 'case_relate', 'log', 'case_stage_log', 'pipeline_templates', 'pipeline_stages',
  'app_settings', 'field_defs', 'entity_folders', 'booking_views', 'brands'];
const DATA = ['cases', 'case_relate', 'log', 'case_stage_log', 'app_settings', 'brands'];

// The intake template and three of its stages (ids as live 2026-12-28; config, no client data).
const INTAKE = 1;
const STAGES = { lead: [1, 1, 'Open', 0], consult_booked: [2, 4, 'Open', 0], dead_lead: [22, 11, 'Closed', 1] };
const TYPES = { Bankruptcy: ['Chapter 7'], Mediation: [], 'Civil Litigation': [], Other: [] };
const BK = { id: 7, slug: 'bk-consult', create_case_type: 'Bankruptcy', brand_id: null };
const MED = { id: 5, slug: 'mediate', create_case_type: 'Mediation', brand_id: 1 };

d('leads L1c on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const withConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  const caseRows = async () => q('SELECT case_id, case_type, brand_id FROM cases ORDER BY case_open_date, case_id');
  const brandCol = async () => (await q(
    `SELECT COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, EXTRA AS x, COLUMN_COMMENT AS cm, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND COLUMN_NAME = 'brand_id'`))[0];
  const setComment = (text) => q(`ALTER TABLE cases MODIFY COLUMN brand_id int unsigned DEFAULT NULL COMMENT ${pool.escape(text)}`);

  /** An open lead of `contact`'s: made by the real intake path, staged on the intake template, opened `daysAgo` days ago. */
  async function seedLead(contact, type, { daysAgo = 0, stage = 'lead', brand = null, rawType } = {}) {
    const r = await intakeService.intakeCase(pool, { contact_id: contact, case_type: type, duplicate: 'duplicate' }, { allowBlankType: true });
    if (r.outcome !== 'created') throw new Error(`seedLead: ${JSON.stringify(r)}`);
    const s = STAGES[stage];
    await q(`INSERT INTO case_stage_log (case_id, template_id, stage_id, stage_key, case_stage, entered_at, source)
             VALUES (?, ?, ?, ?, ?, '2026-12-01 09:00:00', 'system')`, [r.case_id, INTAKE, s[0], stage, s[2]]);
    await q('UPDATE cases SET case_open_date = DATE_SUB(?, INTERVAL ? DAY), brand_id = ? WHERE case_id = ?', ['2026-12-20', daysAgo, brand, r.case_id]);
    if (rawType !== undefined) await q('UPDATE cases SET case_type = ? WHERE case_id = ?', [rawType, r.case_id]);
    return r.case_id;
  }

  beforeAll(async () => {
    jest.spyOn(caseService, 'ensureCaseDropboxFolder').mockResolvedValue({ existed: true });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user, password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    await build(pool, TABLES);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await q(`INSERT INTO pipeline_templates (id, name, role, active) VALUES (?, 'Intake', 'intake', 1)`, [INTAKE]);
    for (const [key, s] of Object.entries(STAGES)) {
      await q(`INSERT INTO pipeline_stages (id, template_id, stage_number, stage_key, internal_label, case_stage, is_terminal, active, lane) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'main')`,
        [s[0], INTAKE, s[1], key, key, s[2], s[3]]);
    }
  });

  beforeEach(async () => {
    for (const t of DATA) await q(`DELETE FROM \`${t}\``);
    await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', ['fe-case_types', JSON.stringify(TYPES)]);
    await q(`INSERT INTO brands (id, name, slug, active) VALUES (1, 'Mediation Center', 'vmc', 1), (2, 'Old Brand', 'old', 0)`);
    fieldDefs.bump();
    brandService.invalidate();
    domainEvents.emit.mockClear();
    alert.mockClear();
    await primeFirm();
  });

  afterAll(async () => {
    resetFirm();
    jest.restoreAllMocks();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  // ── which lead a booking joins ──
  describe('the lead a booking joins is one of the view\'s type', () => {
    test('a lead of the view\'s type is joined; nothing is created', async () => {
      const lead = await seedLead(601, 'Mediation');
      expect(await bookingCase(pool, MED, 601)).toEqual({ case_id: lead, created: false });
      expect((await caseRows()).map((r) => r.case_id)).toEqual([lead]);
    });

    test.each([
      ['a Bankruptcy lead, booking a Mediation view', 'Bankruptcy', MED, 'Mediation'],
      ['a Mediation lead, booking the Bankruptcy view', 'Mediation', BK, 'Bankruptcy'],
      ['an Other lead (tonight\'s QT95JG7E shape), booking the Bankruptcy view', 'Other', BK, 'Bankruptcy'],
      ['a lead with NO type, booking the Bankruptcy view', '', BK, 'Bankruptcy'],
    ])('%s: not joined — a second case of the view\'s type, the lead untouched', async (_name, leadType, view, madeType) => {
      const lead = await seedLead(602, leadType, { brand: null });
      const r = await bookingCase(pool, view, 602);
      expect([r.created, r.case_id === lead]).toEqual([true, false]);
      const rows = await caseRows();
      expect(rows.find((c) => c.case_id === lead)).toEqual({ case_id: lead, case_type: leadType, brand_id: null });
      expect(rows.find((c) => c.case_id === r.case_id).case_type).toBe(madeType);
      expect(rows).toHaveLength(2);
    });

    test('an OLDER lead of the type is joined past a NEWER lead of another type — the type is in the statement, not a filter on its one row', async () => {
      const older = await seedLead(603, 'Mediation', { daysAgo: 30 });
      const newer = await seedLead(603, 'Bankruptcy', { daysAgo: 1 });
      expect(await bookingCase(pool, MED, 603)).toEqual({ case_id: older, created: false });
      expect(await bookingCase(pool, BK, 603)).toEqual({ case_id: newer, created: false });
      expect(await caseRows()).toHaveLength(2);
    });

    test('of two leads of the type, the newest is joined', async () => {
      await seedLead(604, 'Mediation', { daysAgo: 30 });
      const newer = await seedLead(604, 'Mediation', { daysAgo: 2 });
      await seedLead(604, 'Bankruptcy', { daysAgo: 1 });
      expect(await bookingCase(pool, MED, 604)).toEqual({ case_id: newer, created: false });
    });

    test('letter case and trailing spaces in the stored type are ignored (cases.case_type is utf8mb4_general_ci)', async () => {
      const lead = await seedLead(605, 'Mediation', { rawType: 'mediation ' });
      expect(await bookingCase(pool, MED, 605)).toEqual({ case_id: lead, created: false });
    });

    test('a dead lead of the type is not joined, and another contact\'s lead of the type is not either', async () => {
      const dead = await seedLead(606, 'Mediation', { stage: 'dead_lead' });
      await seedLead(607, 'Mediation');
      const r = await bookingCase(pool, MED, 606);
      expect([r.created, r.case_id === dead]).toEqual([true, false]);
    });
  });

  // ── the lookup's other caller ──
  describe('findIntakeCase with no type — the intake_case internal function\'s call', () => {
    test('is still cross-type: the newest open lead of ANY type, as before L1c', async () => {
      await seedLead(701, 'Mediation', { daysAgo: 30 });
      const newer = await seedLead(701, 'Bankruptcy', { daysAgo: 1 });
      expect(await intakeService.findIntakeCase(pool, 701)).toEqual({ case_id: newer, stage_key: 'lead', internal_label: 'lead' });
      expect((await intakeService.findIntakeCase(pool, 701, {})).case_id).toBe(newer);
      const untyped = await seedLead(702, '');
      expect((await intakeService.findIntakeCase(pool, 702)).case_id).toBe(untyped);
    });

    test('a type that is not text never narrows — an array or a number is the cross-type lookup, not "case_type = 0"', async () => {
      const lead = await seedLead(703, 'Bankruptcy');
      for (const caseType of [[0], ['Mediation'], 0, 5, true, { a: 1 }, null, '', '  ']) {
        expect([caseType, (await intakeService.findIntakeCase(pool, 703, { caseType }) || {}).case_id]).toEqual([caseType, lead]);
      }
      expect(await intakeService.findIntakeCase(pool, 703, { caseType: 'Mediation' })).toBeNull();
      expect((await intakeService.findIntakeCase(pool, 703, { caseType: ' bankruptcy ' })).case_id).toBe(lead);
    });
  });

  // ── the brand ──
  describe('the brand of a booking\'s case', () => {
    test('a case the booking CREATES stores the view\'s brand; a view with none stores NULL', async () => {
      const a = await bookingCase(pool, MED, 801);
      const b = await bookingCase(pool, BK, 802);
      expect([a.created, b.created]).toEqual([true, true]);
      const rows = await caseRows();
      expect(rows.find((c) => c.case_id === a.case_id)).toEqual({ case_id: a.case_id, case_type: 'Mediation', brand_id: 1 });
      expect(rows.find((c) => c.case_id === b.case_id)).toEqual({ case_id: b.case_id, case_type: 'Bankruptcy', brand_id: null });
      expect(alert).not.toHaveBeenCalled();
    });

    test('a lead that is JOINED keeps its own brand — one it has, and none', async () => {
      const none = await seedLead(803, 'Mediation', { brand: null });
      expect(await bookingCase(pool, MED, 803)).toEqual({ case_id: none, created: false });
      const other = await seedLead(804, 'Bankruptcy', { brand: 1 });
      expect(await bookingCase(pool, BK, 804)).toEqual({ case_id: other, created: false });
      expect(await caseRows()).toEqual(expect.arrayContaining([
        { case_id: none, case_type: 'Mediation', brand_id: null },
        { case_id: other, case_type: 'Bankruptcy', brand_id: 1 },
      ]));
      expect(alert).not.toHaveBeenCalled();
    });

    test.each([
      ['retired', 2, 'That brand is retired — pick an active brand or the firm.'],
      ['unknown', 99, 'Brand 99 does not exist.'],
    ])('a %s brand: the case is made WITHOUT a brand, the booking is not refused, one warning names the view and the brand id', async (_name, brandId, why) => {
      const r = await bookingCase(pool, { ...MED, brand_id: brandId }, 805);
      expect(r.created).toBe(true);
      expect(await caseRows()).toEqual([{ case_id: r.case_id, case_type: 'Mediation', brand_id: null }]);
      expect(alert.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({
        kind: 'booking_case_brand', severity: 'warning',
        message: `view=mediate contact=805 brand_id=${brandId}: ${why}`,
      })]);
    });

    test('intakeCase: a brand in the BODY stores nothing; the option stores it; a retired brand in the option is a 400 and no case', async () => {
      const body = { contact_id: 806, case_type: 'Mediation', duplicate: 'duplicate' };
      const fromBody = await intakeService.intakeCase(pool, { ...body, brand_id: 1, brandId: 1 });
      const fromOpts = await intakeService.intakeCase(pool, { ...body, brand_id: 2 }, { brandId: 1 });
      expect([fromBody.outcome, fromOpts.outcome]).toEqual(['created', 'created']);
      const rows = await caseRows();
      expect(rows.find((c) => c.case_id === fromBody.case_id).brand_id).toBeNull();
      expect(rows.find((c) => c.case_id === fromOpts.case_id).brand_id).toBe(1);
      await expect(intakeService.intakeCase(pool, body, { brandId: 2 })).rejects.toMatchObject({ status: 400 });
      expect(await caseRows()).toHaveLength(2);
      expect(await q('SELECT COUNT(*) AS n FROM case_relate')).toEqual([{ n: 2 }]);
    });
  });

  // ── the comment on cases.brand_id ──
  describe('scripts/leadsL1cCaseBrandComment.js', () => {
    const run = (apply) => withConn(async (c) => { const said = []; const r = await C.run(c, { apply, log: (s) => said.push(s) }); return { ...r, said: said.join('\n') }; });
    const runErr = async (apply) => { try { await run(apply); return null; } catch (e) { return e.message; } };

    test('CHECK on the pre-L1c comment: GO, names --apply, writes nothing', async () => {
      await setComment(C.OLD_COMMENT);
      const before = await brandCol();
      const r = await run(false);
      expect([r.ok, r.changed]).toEqual([true, false]);
      expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/leadsL1cCaseBrandComment.js --apply');
      expect(r.said).toContain('cases.brand_id comment: to change');
      expect(await brandCol()).toEqual(before);
    });

    test('--apply changes the comment and ONLY the comment: type, NULL, default, extra, position and every row as they were', async () => {
      await setComment(C.OLD_COMMENT);
      const made = await bookingCase(pool, MED, 901);
      const before = await brandCol();
      const rowsBefore = await caseRows();
      const r = await run(true);
      expect([r.ok, r.changed]).toEqual([true, true]);
      expect(r.line).toMatch(/^GO — the comment on cases\.brand_id is current \(1 cases, 1 branded\)\./);
      const after = await brandCol();
      expect(after).toEqual({ ...before, cm: C.NEW_COMMENT });
      expect([after.ty, after.n, after.d, after.x]).toEqual(['int unsigned', 'YES', null, '']);
      expect(await caseRows()).toEqual(rowsBefore);
      expect(rowsBefore[0]).toMatchObject({ case_id: made.case_id, brand_id: 1 });
    });

    test('a second run — CHECK or --apply — finds it current and changes nothing', async () => {
      await setComment(C.NEW_COMMENT);
      const before = await brandCol();
      expect((await run(false)).line).toBe('GO — CHECK passed, nothing left to do.');
      const r = await run(true);
      expect([r.ok, r.changed, r.line]).toEqual([true, false, 'GO — nothing left to do.']);
      expect(await brandCol()).toEqual(before);
    });

    test('a comment it does not know is refused — CHECK and --apply — and left as it is', async () => {
      await setComment('somebody else wrote this');
      for (const apply of [false, true]) {
        expect(await runErr(apply)).toMatch(/carries a comment this script does not know — not overwriting it: "somebody else wrote this"/);
      }
      expect((await brandCol()).cm).toBe('somebody else wrote this');
    });

    test('a column of another shape (type, NOT NULL, a default) is refused untouched', async () => {
      const shapes = [
        ['bigint unsigned DEFAULT NULL', /unexpected shape \(bigint unsigned/],
        ['int unsigned NOT NULL', /unexpected shape \(int unsigned, nullable NO, default null/],
        ['int unsigned DEFAULT 1', /unexpected shape \(int unsigned, nullable YES, default 1/],
      ];
      try {
        for (const [shape, re] of shapes) {
          await q(`ALTER TABLE cases MODIFY COLUMN brand_id ${shape} COMMENT ${pool.escape(C.OLD_COMMENT)}`);
          expect([shape, await runErr(true)]).toEqual([shape, expect.stringMatching(re)]);
          expect([shape, (await brandCol()).cm]).toEqual([shape, C.OLD_COMMENT]);
        }
      } finally {
        await setComment(C.OLD_COMMENT);
      }
    });

    test('the new text fits a column comment and says what L1c made true', () => {
      expect(C.NEW_COMMENT.length).toBeLessThanOrEqual(1024);
      expect(C.NEW_COMMENT).toContain('STAMPED at creation from the booking view');
      expect(C.NEW_COMMENT).toContain('a lead a booking joins keeps its own');
      expect(C.SET_COMMENT).toBe(`MODIFY COLUMN \`brand_id\` int unsigned DEFAULT NULL COMMENT '${C.NEW_COMMENT}'`);   // no quote in it to double
    });
  });
});
