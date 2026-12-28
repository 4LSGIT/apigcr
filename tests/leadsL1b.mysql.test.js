/**
 * Leads L1b on real MySQL — the migration, the case a booking belongs to, and
 * the share image a brand stores.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (e.g. yc_leads_l1b_test):
 * it drops and rebuilds every table it touches, and several sibling twins
 * build the same names. Tables are lifted from ref/database.sql with their
 * key / AUTO_INCREMENT blocks (tests/helpers/commsArchiveSchema.js), FK
 * constraints and triggers left out. The three L1b columns are NOT taken from
 * the dump: the suite drops whichever of them its build produced and adds them
 * with scripts/leadsL1bMigrate.js, so the columns are the migration's whether
 * or not the dump has caught up.
 *
 * Real intakeService, caseService, caseTypeVocab and brandService on a real
 * pool; routes/booking.js's own bookingCase. Stubbed: the event emit and the
 * detached Dropbox folder call — neither is this slice's.
 *
 * What it pins on the engine:
 *   - the migration: CHECK writes nothing, --apply adds exactly the three
 *     columns and they read back as written, a second run adds nothing, and a
 *     column of another shape is a NO-GO that alters nothing;
 *   - the OPEN LEAD set. The intake pipeline as 4LSG has it (template 1 and
 *     its twelve stages, read from the live rows 2026-12-28; config, no client
 *     data): a booking joins the contact's case OF THE VIEW'S TYPE (the type
 *     rule is leads L1c's, tests/leadsL1c.mysql.test.js) whose LATEST stage is lead,
 *     reached_out, contact_made, consult_booked, intake_complete,
 *     consult_held, contract_sent, no_show, not_eligible_yet, not_interested
 *     or retained (a non-terminal stage of the intake template, the stage's
 *     own `active` flag notwithstanding) — and opens a NEW case when the
 *     latest stage is dead_lead (terminal), is on a case-role template, when
 *     the case has no stage log at all (a legacy Open case of the same type
 *     included), when cases.case_stage is Closed or Concluded, or when the
 *     contact is not the case's Primary;
 *   - the new case: the firm's spelling of the type, a Primary relation, the
 *     log row, and one case per booking that finds no lead;
 *   - a type the firm no longer has: BOOKING_CASE_TYPE_UNKNOWN and no row;
 *   - brandService stores and clears share_image_url, and refuses an SVG.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/leadsL1b.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l1b npx jest tests/leadsL1b.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l1b_test npx jest tests/leadsL1b.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const domainEvents = require('../lib/domainEvents');
const fieldDefs = require('../services/fieldDefService');
const caseService = require('../services/caseService');
const brandService = require('../services/brandService');
const M = require('../scripts/leadsL1bMigrate');
const { bookingCase } = require('../routes/booking')._test;

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL1b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['cases', 'case_relate', 'log', 'case_stage_log', 'pipeline_templates', 'pipeline_stages',
  'app_settings', 'field_defs', 'entity_folders', 'booking_views', 'brands'];
const DATA = ['cases', 'case_relate', 'log', 'case_stage_log', 'app_settings', 'brands'];

// 4LSG's intake pipeline (pipeline_templates 1, pipeline_stages of it) as read live 2026-12-28:
// [id, stage_number, stage_key, case_stage, is_terminal, active, lane]. Template 2 stands for every case-role template.
const INTAKE = 1; const CASE_TPL = 2;
const INTAKE_STAGES = [
  [1, 1, 'lead', 'Open', 0, 1, 'main'], [48, 2, 'reached_out', 'Open', 0, 1, 'main'], [49, 3, 'contact_made', 'Open', 0, 1, 'main'],
  [2, 4, 'consult_booked', 'Open', 0, 1, 'main'], [17, 5, 'intake_complete', 'Open', 0, 1, 'main'], [3, 6, 'consult_held', 'Open', 0, 1, 'main'],
  [18, 7, 'contract_sent', 'Open', 0, 1, 'main'], [19, 8, 'no_show', 'Open', 0, 1, 'offramp'], [20, 9, 'not_eligible_yet', 'Open', 0, 1, 'offramp'],
  [21, 10, 'not_interested', 'Open', 0, 1, 'offramp'], [22, 11, 'dead_lead', 'Closed', 1, 1, 'offramp'], [4, 12, 'retained', 'Pending', 0, 0, 'main'],
];
const CASE_STAGE = [900, 1, 'signed_up', 'Pending', 0, 1, 'main'];
const OPEN_LEAD = ['lead', 'reached_out', 'contact_made', 'consult_booked', 'intake_complete', 'consult_held', 'contract_sent',
  'no_show', 'not_eligible_yet', 'not_interested', 'retained'];
const TYPES = { Bankruptcy: ['Chapter 7', 'Chapter 13'], 'Civil Litigation': [], Other: [] };
const VIEW = { id: 7, slug: 'bk-consult', create_case_type: 'bankruptcy' };

d('leads L1b on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const withConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  const l1bColumns = async () => (await q(
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c, COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLLATION_NAME AS coll, COLUMN_COMMENT AS cm
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
        AND ((TABLE_NAME = 'booking_views' AND COLUMN_NAME IN ('create_case_type', 'share_image_url')) OR (TABLE_NAME = 'brands' AND COLUMN_NAME = 'share_image_url'))
      ORDER BY 1`));
  const dropL1b = async () => {
    for (const { c } of await l1bColumns()) { const [t, n] = c.split('.'); await q(`ALTER TABLE \`${t}\` DROP COLUMN \`${n}\``); }
  };
  const caseIds = async () => (await q('SELECT case_id FROM cases ORDER BY case_id')).map((r) => r.case_id);
  /** A case of `contact`'s, made by the real intake path, then placed: stage log rows in order, the legacy column, the relation. */
  async function seedCase(contact, { stages = [], legacy = null, relate = 'Primary', type = 'Bankruptcy' } = {}) {
    const intake = require('../services/intakeService');
    const r = await intake.intakeCase(pool, { contact_id: contact, case_type: type, duplicate: 'duplicate' });
    if (r.outcome !== 'created') throw new Error(`seedCase: ${JSON.stringify(r)}`);
    let minute = 0;
    for (const key of stages) {
      const row = key === CASE_STAGE[2] ? [CASE_TPL, CASE_STAGE] : [INTAKE, INTAKE_STAGES.find((s) => s[2] === key)];
      if (!row[1]) throw new Error(`seedCase: no stage ${key}`);
      await q(`INSERT INTO case_stage_log (case_id, template_id, stage_id, stage_key, case_stage, entered_at, source)
               VALUES (?, ?, ?, ?, ?, TIMESTAMP('2026-12-01 09:00:00') + INTERVAL ? MINUTE, 'system')`,
        [r.case_id, row[0], row[1][0], key, row[1][3], minute++]);
    }
    if (legacy) await q('UPDATE cases SET case_stage = ? WHERE case_id = ?', [legacy, r.case_id]);
    if (relate !== 'Primary') await q('UPDATE case_relate SET case_relate_type = ? WHERE case_relate_case_id = ?', [relate, r.case_id]);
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
    await dropL1b();                         // the columns come from the migration below, whatever the dump holds
    await q(`INSERT INTO pipeline_templates (id, name, role, active) VALUES (?, 'Intake', 'intake', 1), (?, 'Bankruptcy — Chapter 7', 'case', 1)`, [INTAKE, CASE_TPL]);
    for (const [tpl, s] of [...INTAKE_STAGES.map((s) => [INTAKE, s]), [CASE_TPL, CASE_STAGE]]) {
      await q(`INSERT INTO pipeline_stages (id, template_id, stage_number, stage_key, internal_label, case_stage, is_terminal, active, lane) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [s[0], tpl, s[1], s[2], s[2], s[3], s[4], s[5], s[6]]);
    }
  });

  beforeEach(async () => {
    for (const t of DATA) await q(`DELETE FROM \`${t}\``);
    await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', ['fe-case_types', JSON.stringify(TYPES)]);
    fieldDefs.bump();
    brandService.invalidate();
    domainEvents.emit.mockClear();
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

  // ── the migration (first: the rest of the suite runs on the columns it adds) ──
  describe('scripts/leadsL1bMigrate.js', () => {
    test('CHECK on a schema without the columns: GO, the plan printed, nothing written', async () => {
      expect(await l1bColumns()).toEqual([]);
      const said = [];
      const r = await withConn((c) => M.run(c, { apply: false, say: (s) => said.push(s) }));
      expect([r.ok, r.added]).toEqual([true, []]);
      expect(r.line).toMatch(/^GO — CHECK passed, nothing written\./);
      expect(said.join('\n')).toContain('Plan (3 statements):');
      expect(await l1bColumns()).toEqual([]);
    });

    test('--apply adds the three columns: varchar, NULL by default, the tables\' collation, the comment as written', async () => {
      const r = await withConn((c) => M.run(c, { apply: true, say: () => {} }));
      expect(r.ok).toBe(true);
      expect(r.line).toMatch(/^GO — migration applied\./);
      expect(r.added).toEqual(['booking_views.create_case_type', 'booking_views.share_image_url', 'brands.share_image_url']);
      const cols = await l1bColumns();
      expect(cols.map((c) => [c.c, c.ty, c.n, c.d, c.coll])).toEqual([
        ['booking_views.create_case_type', 'varchar(40)', 'YES', null, 'utf8mb4_general_ci'],
        ['booking_views.share_image_url', 'varchar(500)', 'YES', null, 'utf8mb4_general_ci'],
        ['brands.share_image_url', 'varchar(500)', 'YES', null, 'utf8mb4_general_ci'],
      ]);
      for (const c of cols) expect(c.cm).toMatch(/^Leads L1b: /);
      expect(cols[0].cm).toContain("one of the firm's case types (setting fe-case_types)");   // the doubled quote read back as one
    });

    test('a second run — CHECK or --apply — finds them in place and adds nothing', async () => {
      for (const apply of [false, true]) {
        const r = await withConn((c) => M.run(c, { apply, say: () => {} }));
        expect([r.ok, r.added]).toEqual([true, []]);
        expect(r.line).toMatch(/^GO — all three columns are in place as expected; nothing to apply\./);
      }
    });

    test('a column there with another shape is a NO-GO and nothing is altered — the absent one is not added either', async () => {
      await q('ALTER TABLE booking_views DROP COLUMN create_case_type');
      await q('ALTER TABLE brands MODIFY COLUMN share_image_url varchar(255) DEFAULT NULL');
      try {
        const said = [];
        const r = await withConn((c) => M.run(c, { apply: true, say: (s) => said.push(s) }));
        expect([r.ok, r.added]).toEqual([false, []]);
        expect(r.line).toMatch(/^NO-GO — a column is there with another shape/);
        expect((await l1bColumns()).map((c) => [c.c, c.ty])).toEqual([['booking_views.share_image_url', 'varchar(500)'], ['brands.share_image_url', 'varchar(255)']]);
      } finally {
        await q('ALTER TABLE brands DROP COLUMN share_image_url');
        const back = await withConn((c) => M.run(c, { apply: true, say: () => {} }));
        expect([back.ok, back.added]).toEqual([true, ['booking_views.create_case_type', 'brands.share_image_url']]);   // and it resumes: only what is absent
      }
    });

    test('the BR1 script still reads brands as the table it made (its LATER_COLUMNS names the new column)', () => {
      expect(require('../scripts/brandsBr1Migrate').LATER_COLUMNS).toContain('share_image_url');
    });

    test('a booking view stores a case type and a share image, NULL when not given', async () => {
      await q('DELETE FROM booking_views');
      await q(`INSERT INTO booking_views (slug, title, appt_type, provider_ids, create_case_type, share_image_url) VALUES ('with', 'W', 'Consultation', '[1]', 'Bankruptcy', 'https://cdn.example/s.png'), ('without', 'N', 'Consultation', '[1]', NULL, NULL)`);
      expect(await q('SELECT slug, create_case_type, share_image_url FROM booking_views ORDER BY slug')).toEqual([
        { slug: 'with', create_case_type: 'Bankruptcy', share_image_url: 'https://cdn.example/s.png' },
        { slug: 'without', create_case_type: null, share_image_url: null },
      ]);
    });
  });

  // ── the case a booking belongs to ──
  describe('bookingCase', () => {
    test('a contact with no case: a new case of the firm\'s spelling of the type, Primary to the contact, logged; case.created emitted as an intake', async () => {
      const r = await bookingCase(pool, VIEW, 501);
      expect(r).toEqual({ case_id: expect.stringMatching(/^[A-Za-z0-9]{1,8}$/), created: true });   // appts.appt_case_id is varchar(8)
      expect(await q('SELECT case_id, case_type, case_stage, brand_id FROM cases')).toEqual([{ case_id: r.case_id, case_type: 'Bankruptcy', case_stage: expect.any(String), brand_id: null }]);
      expect(await q('SELECT case_relate_case_id AS c, case_relate_client_id AS p, case_relate_type AS t FROM case_relate')).toEqual([{ c: r.case_id, p: 501, t: 'Primary' }]);
      const log = await q('SELECT log_type, log_link, log_data FROM log');
      expect(log.map((l) => [l.log_type, l.log_link, JSON.parse(l.log_data).action])).toEqual([['update', r.case_id, 'case_created']]);
      expect(domainEvents.emit.mock.calls.map((c) => [c[1], c[2].case_id, c[2].contact_id, c[2].source])).toEqual([['case.created', r.case_id, 501, 'intake']]);
    });

    test.each(OPEN_LEAD)('an open lead — latest stage %s — is joined: its id, created false, no second case', async (stage) => {
      const lead = await seedCase(601, { stages: ['lead', stage].slice(stage === 'lead' ? 1 : 0), legacy: INTAKE_STAGES.find((s) => s[2] === stage)[3] });
      domainEvents.emit.mockClear();
      expect(await bookingCase(pool, VIEW, 601)).toEqual({ case_id: lead, created: false });
      expect(await caseIds()).toEqual([lead]);
      expect(domainEvents.emit).not.toHaveBeenCalled();
    });

    test('the set above is every non-terminal stage of the intake template, and only dead_lead is terminal', async () => {
      const rows = await q('SELECT stage_key FROM pipeline_stages WHERE template_id = ? AND is_terminal = 0 ORDER BY stage_number', [INTAKE]);
      expect(rows.map((r) => r.stage_key).sort()).toEqual([...OPEN_LEAD].sort());
      expect((await q('SELECT stage_key FROM pipeline_stages WHERE template_id = ? AND is_terminal = 1', [INTAKE])).map((r) => r.stage_key)).toEqual(['dead_lead']);
    });

    test('an open lead of ANOTHER type is NOT joined (leads L1c — tests/leadsL1c.mysql.test.js has the rule): a new case of the view\'s type', async () => {
      const lead = await seedCase(602, { stages: ['lead'], type: 'Civil Litigation' });
      const r = await bookingCase(pool, VIEW, 602);
      expect([r.created, r.case_id === lead]).toEqual([true, false]);
      expect(await q('SELECT case_type FROM cases WHERE case_id = ?', [r.case_id])).toEqual([{ case_type: 'Bankruptcy' }]);
    });

    test.each([
      ['its latest stage is dead_lead', { stages: ['lead', 'dead_lead'] }],
      ['its latest stage is on a case-role template', { stages: ['lead', 'consult_booked', 'signed_up'] }],
      ['it has no stage log — a legacy Open case of the same type', { stages: [], legacy: 'Open' }],
      ['cases.case_stage is Closed', { stages: ['lead'], legacy: 'Closed' }],
      ['cases.case_stage is Concluded', { stages: ['consult_held'], legacy: 'Concluded' }],
      ['the contact is Secondary on it', { stages: ['lead'], relate: 'Secondary' }],
      ['the contact is Other on it', { stages: ['lead'], relate: 'Other' }],
    ])('NOT joined when %s: a new case', async (_why, seed) => {
      const old = await seedCase(701, seed);
      const r = await bookingCase(pool, VIEW, 701);
      expect(r.created).toBe(true);
      expect(r.case_id).not.toBe(old);
      expect(await caseIds()).toEqual([old, r.case_id].sort());
      expect(await q('SELECT case_type FROM cases WHERE case_id = ?', [r.case_id])).toEqual([{ case_type: 'Bankruptcy' }]);
    });

    test('a lead that went dead and was revived is joined: the LATEST stage decides', async () => {
      const lead = await seedCase(702, { stages: ['lead', 'dead_lead', 'reached_out'] });
      expect(await bookingCase(pool, VIEW, 702)).toEqual({ case_id: lead, created: false });
    });

    test('another contact\'s open lead is not joined', async () => {
      const theirs = await seedCase(801, { stages: ['lead'] });
      const r = await bookingCase(pool, VIEW, 802);
      expect([r.created, r.case_id === theirs]).toEqual([true, false]);
    });

    test('a type the firm no longer has: BOOKING_CASE_TYPE_UNKNOWN, no case, no relation, no log row', async () => {
      await expect(bookingCase(pool, { ...VIEW, create_case_type: 'Probate' }, 901)).rejects.toMatchObject({ code: 'BOOKING_CASE_TYPE_UNKNOWN' });
      await q("DELETE FROM app_settings WHERE `key` = 'fe-case_types'");
      await expect(bookingCase(pool, VIEW, 901)).rejects.toMatchObject({ code: 'BOOKING_CASE_TYPE_UNKNOWN' });
      expect([await caseIds(), await q('SELECT * FROM case_relate'), await q('SELECT * FROM log')]).toEqual([[], [], []]);
      expect(domainEvents.emit).not.toHaveBeenCalled();
    });

    test('an unknown type still joins nothing and creates nothing even when the contact HAS an open lead', async () => {
      const lead = await seedCase(902, { stages: ['lead'] });
      await expect(bookingCase(pool, { ...VIEW, create_case_type: 'Probate' }, 902)).rejects.toMatchObject({ code: 'BOOKING_CASE_TYPE_UNKNOWN' });
      expect(await caseIds()).toEqual([lead]);
    });
  });

  // ── the brand's share image ──
  describe('brandService share_image_url', () => {
    test('stored on create, changed and cleared on update; an SVG and a plain-http address are a 400 and the row keeps its value', async () => {
      const made = await brandService.create(pool, { name: 'Mediation Brand', slug: 'vmc', share_image_url: ' https://cdn.example/vmc-share.png ' });
      const id = made.id;
      const stored = async () => (await q('SELECT share_image_url FROM brands WHERE id = ?', [id]))[0].share_image_url;
      expect(await stored()).toBe('https://cdn.example/vmc-share.png');
      await brandService.update(pool, id, { share_image_url: 'https://cdn.example/two.jpg' });
      expect(await stored()).toBe('https://cdn.example/two.jpg');
      for (const bad of ['https://cdn.example/logo.svg', 'http://cdn.example/two.jpg']) {
        await expect(brandService.update(pool, id, { share_image_url: bad })).rejects.toMatchObject({ status: 400 });
        expect(await stored()).toBe('https://cdn.example/two.jpg');
      }
      await brandService.update(pool, id, { share_image_url: '' });
      expect(await stored()).toBeNull();
    });
  });
});
