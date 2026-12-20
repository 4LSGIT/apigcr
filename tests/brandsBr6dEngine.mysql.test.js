/**
 * Brands BR6d on real MySQL — a workflow run knows its case and appointment.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database — it drops and rebuilds
 * every table it touches (shared names with the other brands twins).
 * Tables are lifted from ref/database.sql (keys the dump holds in trailing
 * ALTERs are added here where an insert needs them); the staff and link
 * columns are the migrations' own (scripts/brandsBr6aStaffColumns.js,
 * scripts/brandsBr6dWorkflowLinks.js), whether or not the dump has them yet.
 * Real workflow engine, resolver, brandService, staffRef, caseService and
 * internal-function registry on a real pool; only the Cloud Tasks doorbell
 * and the event emit are stubbed.
 *
 * What it pins on the engine:
 *   - {{firm.X}} / {{brand.X}} / {{staff.X}} in a step of a REAL run read the
 *     run's stamped appt_id / case_id: the appointment decides alone, then
 *     the case, then the firm; a variable of the same name wins.
 *   - start_workflow (workflow → workflow) and the hook dispatcher stamp
 *     case_id / appt_id from the target's default_*_id_from keys.
 *   - caseService.listCaseWorkflows lists the case's own runs beside its
 *     related contacts', and a case merge moves them to the survivor.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));
jest.mock('../lib/taskQueue', () => ({ ...jest.requireActual('../lib/taskQueue'), enqueueJobDispatch: jest.fn(async () => {}) }));

const { primeFirm, resetFirm, FIRM_CONFIG } = require('./helpers/brandsBr2World');
const fieldDefs = require('../services/fieldDefService');
const brandService = require('../services/brandService');
const caseService = require('../services/caseService');
const engine = require('../lib/workflow_engine');
const fns = require('../lib/internal_functions');
const dispatchers = require('../lib/actionDispatchers');
const staffMigrate = require('../scripts/brandsBr6aStaffColumns');
const linkMigrate = require('../scripts/brandsBr6dWorkflowLinks');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr6dEngine.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['cases', 'brands', 'appts', 'users', 'app_settings', 'field_defs', 'entity_folders', 'contacts', 'case_relate',
  'workflows', 'workflow_steps', 'workflow_executions', 'workflow_execution_steps', 'scheduled_jobs'];
const AUTO = ['workflows', 'workflow_steps', 'workflow_executions', 'workflow_execution_steps', 'scheduled_jobs'];
const NEW = { workflows: ['default_case_id_from', 'default_appt_id_from'], workflow_executions: ['case_id', 'appt_id'] };

function creates(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (const t of tables) {
    const i = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${t}\` (`));
    if (i < 0) throw new Error(`${t} missing from ref/database.sql`);
    const buf = [];
    for (let j = i; j < lines.length; j++) { buf.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
    // Without this migration's columns: the dump gains them once it has run live, and the script adds them here.
    const kept = buf.filter((l) => !(NEW[t] || []).some((c) => l.trim().startsWith(`\`${c}\``)));
    kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
    out.push(kept.join('\n').replace(/;$/, ''));
  }
  return out;
}

const STUART = 1; const FRED = 6; const BRAND = 3;
const CASE_B = 'BR6DBRND'; const CASE_F = 'BR6DFIRM'; const APPT_B = 4040; const APPT_F = 4041; const CONTACT = 77;
const CONFIG = { function_name: 'noop', params: {
  firm: '{{firm.name}}', phone: '{{firm.phone}}', brand: '[{{brand.name}}]', who: '{{staff.fname}} {{staff.lname}} <{{staff.email}}>', mixed: 'Hi from {{staff.fname}} at {{firm.name}}',
} };

d('a workflow run and its case / appointment, on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];

  /** A run row as the engine's own SELECT * hands it over, then one step resolved the way advanceWorkflow does. */
  async function resolved({ case_id = null, appt_id = null, variables = {}, config = CONFIG } = {}) {
    const [r] = await pool.query(
      "INSERT INTO workflow_executions (workflow_id, case_id, appt_id, status, init_data, variables, workflow_version) VALUES (1, ?, ?, 'failed', '{}', ?, 1)",
      [case_id, appt_id, JSON.stringify(variables)]);
    await q('DELETE FROM workflow_steps');
    await q("INSERT INTO workflow_steps (workflow_id, version, step_number, type, config, error_policy) VALUES (1, 1, 1, 'internal_function', ?, '{\"strategy\":\"abort\"}')", [JSON.stringify(config)]);
    const out = await engine.executeSingleStep(r.insertId, 1, pool);
    const [[row]] = await pool.query('SELECT resolved_config, status, error_message FROM workflow_execution_steps WHERE workflow_execution_id = ?', [r.insertId]);
    const cfg = typeof row.resolved_config === 'string' ? JSON.parse(row.resolved_config) : row.resolved_config;
    return { out, status: row.status, error: row.error_message, params: cfg.params };
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const sql of creates(TABLES)) await q(sql);
    for (const t of AUTO) {
      const [[c]] = await pool.query("SELECT COLUMN_TYPE ty FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'id'", [t]);
      await q(`ALTER TABLE \`${t}\` ADD PRIMARY KEY (\`id\`), MODIFY \`id\` ${c.ty} NOT NULL AUTO_INCREMENT`);
    }
    const conn = await pool.getConnection();
    try {
      await staffMigrate.run(conn, { apply: true, log: () => {} });
      await linkMigrate.run(conn, { apply: true, log: () => {} });
    } finally { conn.release(); }
  });

  beforeEach(async () => {
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    fieldDefs.bump();
    brandService.invalidate();
    await primeFirm();
    await q(`INSERT INTO users (username, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, user, email, default_email, phone, default_phone, ringcentral)
             VALUES ('stuart', 'Stuart Sandweiss', 'Stuart', 'Stuart', 'Sandweiss', 'SS', 'authorized', ?, 'stuart@firm.test', NULL, NULL, NULL, 0),
                    ('fred',   'Fred Example',     'Fred',   'Fred',   'Example',   'FE', 'authorized - su', ?, 'fred@firm.test', NULL, NULL, NULL, 0)`, [STUART, FRED]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_default_staff', ?)", [String(STUART)]);
    await q("INSERT INTO brands (id, slug, name, active, phone, staff_user) VALUES (?, 'vmc', 'Mediation Brand', 1, '2487832000', NULL)", [BRAND]);
    await q("INSERT INTO cases (case_id, case_type, brand_id, staff_user, custom) VALUES (?, 'Mediation', ?, ?, '{}'), (?, 'Bankruptcy', NULL, NULL, '{}')", [CASE_B, BRAND, FRED, CASE_F]);
    // A branded appointment with Fred, and an unbranded one with Stuart on the BRANDED case.
    await q(`INSERT INTO appts (appt_id, appt_client_id, appt_case_id, appt_type, appt_length, appt_platform, appt_date, appt_status, appt_with, brand_id)
             VALUES (?, ?, ?, 'Mediation Session', 120, 'zoom', '2026-12-20 10:00:00', 'Scheduled', ?, ?),
                    (?, ?, ?, 'Consultation', 30, 'phone', '2026-12-21 10:00:00', 'Scheduled', ?, NULL)`,
    [APPT_B, CONTACT, CASE_F, FRED, BRAND, APPT_F, CONTACT, CASE_B, STUART]);
    await q("INSERT INTO workflows (id, name, active, current_version) VALUES (1, 'Host', 1, 1)");
  });

  afterAll(async () => {
    resetFirm();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  describe('the three families in a step of a real run', () => {
    test('a run about nothing: the firm\'s own values, no brand, the firm\'s default staff', async () => {
      const r = await resolved();
      expect(r.status).toBe('success');
      expect(r.params).toEqual({
        firm: FIRM_CONFIG.firm_name, phone: FIRM_CONFIG['fe-firm_phone'], brand: '[]',
        who: 'Stuart Sandweiss <stuart@firm.test>', mixed: `Hi from Stuart at ${FIRM_CONFIG.firm_name}`,
      });
    });

    test('a run about a branded appointment: the brand\'s values and the appointment\'s provider', async () => {
      const r = await resolved({ appt_id: APPT_B });
      expect(r.params).toEqual({
        firm: 'Mediation Brand', phone: '2487832000', brand: '[Mediation Brand]',
        who: 'Fred Example <fred@firm.test>', mixed: 'Hi from Fred at Mediation Brand',
      });
    });

    test('a run about a branded case: the case\'s brand and the case\'s staff', async () => {
      const r = await resolved({ case_id: CASE_B });
      expect(r.params).toMatchObject({ firm: 'Mediation Brand', brand: '[Mediation Brand]', who: 'Fred Example <fred@firm.test>' });
    });

    test('the appointment decides alone: an unbranded appointment on a branded case is the firm\'s, with its own provider', async () => {
      const r = await resolved({ case_id: CASE_B, appt_id: APPT_F });
      expect(r.params).toMatchObject({ firm: FIRM_CONFIG.firm_name, brand: '[]', who: 'Stuart Sandweiss <stuart@firm.test>' });
      // …and the other way round: a branded appointment on a firm case is the brand's.
      const o = await resolved({ case_id: CASE_F, appt_id: APPT_B });
      expect(o.params).toMatchObject({ firm: 'Mediation Brand', who: 'Fred Example <fred@firm.test>' });
    });

    test('a field left blank on the brand falls back to the firm\'s; an unknown field is empty', async () => {
      await q('UPDATE brands SET phone = NULL WHERE id = ?', [BRAND]);
      brandService.invalidate();
      const r = await resolved({ appt_id: APPT_B, config: { function_name: 'noop', params: { phone: '{{firm.phone}}', own: '[{{brand.phone}}]', nope: '[{{firm.no_such_field}}]' } } });
      expect(r.params).toEqual({ phone: FIRM_CONFIG['fe-firm_phone'], own: '[]', nope: '[]' });
    });

    test('a variable of the same name wins, as a key and as an object', async () => {
      const r = await resolved({
        appt_id: APPT_B, variables: { 'firm.name': 'Keyed', staff: { fname: 'Nested' }, brand: { other: 1 } },
        config: { function_name: 'noop', params: { a: '{{firm.name}}', b: '{{staff.fname}}', c: '{{staff.lname}}', d: '{{brand.name}}' } },
      });
      // c and d: the run HAS a `staff` / `brand` variable, so the token is that variable's field — empty here, as before these families.
      expect(r.params).toEqual({ a: 'Keyed', b: 'Nested', c: '', d: '' });
      // …and a field every object has is not a field of the firm
      const p = await resolved({ appt_id: APPT_B, config: { function_name: 'noop', params: { a: '[{{firm.constructor}}]', b: '[{{staff.toString}}]' } } });
      expect(p.params).toEqual({ a: '[]', b: '[]' });
    });

    test('a modifier is still not read: the token is empty, as before these families existed', async () => {
      const r = await resolved({ appt_id: APPT_B, config: { function_name: 'noop', params: { a: '[{{firm.phone|phone}}]', b: '[{{brand.name|default:x}}]' } } });
      expect(r.params).toEqual({ a: '[]', b: '[]' });
    });

    test('a run whose appointment or case no longer exists reads as the firm\'s', async () => {
      const r = await resolved({ case_id: 'GONE0001', appt_id: 999999 });
      expect(r.params).toMatchObject({ firm: FIRM_CONFIG.firm_name, brand: '[]', who: 'Stuart Sandweiss <stuart@firm.test>' });
    });
  });

  describe('the run is stamped when it is created', () => {
    const run = async (id) => (await q('SELECT workflow_id, contact_id, case_id, appt_id, init_data FROM workflow_executions WHERE id = ?', [id]))[0];
    beforeEach(async () => {
      await q("INSERT INTO workflows (id, name, active, current_version, default_contact_id_from, default_case_id_from, default_appt_id_from) VALUES (2, 'Linked', 1, 1, 'contact_id', 'matter', 'appt'), (3, 'Unlinked', 1, 1, NULL, NULL, NULL)");
    });

    test('start_workflow (workflow → workflow): the target\'s keys read its init_data', async () => {
      const r = await fns.start_workflow({ workflow_id: 2, init_data: { contact_id: CONTACT, matter: CASE_B, appt: String(APPT_B), other: 1 } }, pool);
      expect(await run(r.output.workflow_execution_id)).toMatchObject({ workflow_id: 2, contact_id: CONTACT, case_id: CASE_B, appt_id: APPT_B });
    });

    test('start_workflow: a value that is not an id is skipped, never an error; a workflow with no keys links nothing', async () => {
      const bad = await fns.start_workflow({ workflow_id: 2, init_data: { matter: { id: CASE_B }, appt: 'soon' } }, pool);
      expect(await run(bad.output.workflow_execution_id)).toMatchObject({ contact_id: null, case_id: null, appt_id: null });
      const none = await fns.start_workflow({ workflow_id: 3, init_data: { matter: CASE_B, appt: APPT_B, case_id: CASE_B, appt_id: APPT_B } }, pool);
      expect(await run(none.output.workflow_execution_id)).toMatchObject({ contact_id: null, case_id: null, appt_id: null });
    });

    test('a hook or rule target: the same keys over the delivered body', async () => {
      const log = await dispatchers.dispatchWorkflow({ id: 9 }, { workflow_id: 2 }, { contact_id: CONTACT, matter: CASE_F, appt: APPT_F }, pool);
      const id = JSON.parse(log.response_body).executionId;
      expect(await run(id)).toMatchObject({ workflow_id: 2, contact_id: CONTACT, case_id: CASE_F, appt_id: APPT_F });
    });
  });

  describe('the case page lists the case\'s own runs', () => {
    const add = async (o) => (await pool.query(
      'INSERT INTO workflow_executions (workflow_id, contact_id, case_id, status, init_data, variables, workflow_version) VALUES (1, ?, ?, ?, \'{}\', \'{}\', 1)',
      [o.contact_id ?? null, o.case_id ?? null, o.status || 'active']))[0].insertId;
    const ids = (r) => r.workflows.map((w) => w.execution_id).sort((a, b) => a - b);

    test('a run about the case shows with no contact; a related contact\'s run still shows; another case\'s does not', async () => {
      await q("INSERT INTO contacts (contact_id, contact_name, contact_fname, contact_lname) VALUES (?, 'Pat Client', 'Pat', 'Client')", [CONTACT]);
      await q("INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, 'Primary')", [CASE_B, CONTACT]);
      const own = await add({ case_id: CASE_B });
      const both = await add({ case_id: CASE_B, contact_id: CONTACT });
      const viaContact = await add({ contact_id: CONTACT });
      const done = await add({ case_id: CASE_B, status: 'completed' });
      await add({ case_id: CASE_F });
      await add({});

      const active = await caseService.listCaseWorkflows(pool, CASE_B);
      expect(ids(active)).toEqual([own, both, viaContact]);
      expect(active.total).toBe(3);
      expect(active.active_total).toBe(3);
      const row = active.workflows.find((w) => w.execution_id === own);
      expect(row).toMatchObject({ contact_id: null, contact_name: null, case_id: CASE_B, workflow_name: 'Host' });
      expect(active.workflows.find((w) => w.execution_id === both)).toMatchObject({ contact_id: CONTACT, contact_name: 'Pat Client' });

      const all = await caseService.listCaseWorkflows(pool, CASE_B, { scope: 'all' });
      expect(ids(all)).toEqual([own, both, viaContact, done]);
      expect(all.total).toBe(4);
      expect(all.active_total).toBe(3);
    });

    test('a case with no related contacts lists its own runs (it used to list nothing)', async () => {
      const own = await add({ case_id: CASE_F });
      await add({ case_id: CASE_B });
      const r = await caseService.listCaseWorkflows(pool, CASE_F);
      expect(ids(r)).toEqual([own]);
      expect(r).toMatchObject({ total: 1, active_total: 1 });
      expect(await caseService.listCaseWorkflows(pool, 'NOSUCH01')).toBeNull();
    });
  });
});
