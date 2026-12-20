// tests/leadsService.mysql.test.js
//
// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds every table it names). services/leadsService.getLeads
// on the real engine, the tables built from their CREATE TABLE in
// ref/database.sql (a column change in the schema reaches this twin) and the
// production session shape (UTC, relaxed sql_mode, mysql2 timezone 'Z'):
//   - lead_workflow_ids decides which workflows' runs are read; another
//     workflow's runs never appear; the run window is the engine's
//   - the entrant window is on the FIRST intake stage row (HAVING on the
//     MIN): a case that entered before the window and moved inside it is not
//     a new lead; rows on another template never make an entrant
//   - latest stage = (entered_at DESC, id DESC); a case now on another
//     template carries that template's stage label and name
//   - primary contact = MIN(Primary), a Secondary never
//   - appt_date arrives as the firm-local naive string it was stored as
//   - cta_links: the run's own workflow mint, parsed, decides the button
//   - no setting / no intake template → the setup flags, no throw
//   - lead_channel_field: an ACTIVE case custom field's virtual column is the
//     channel, its options the labels; an active def whose column never
//     materialized (ER 1054) falls back to derived channels, no 500; a
//     retired def, a key that is not a cf_ key and an unknown key are ignored
//
// Run:  YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_test npx jest tests/leadsService.mysql.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const svc = require('../services/leadsService');
const fieldDefService = require('../services/fieldDefService');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsService.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

// Production's sql_mode (ref/INFRA_GCP.md §7): no STRICT_TRANS_TABLES.
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['workflow_executions', 'workflows', 'cases', 'case_relate', 'contacts', 'case_stage_log',
  'pipeline_templates', 'pipeline_stages', 'appts', 'calendar_item_types', 'cta_links', 'app_settings', 'field_defs'];

function createTableDdl(table) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\` `));
  if (start < 0) throw new Error(`${table} missing from ref/database.sql`);
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('leadsService.getLeads on the real engine', () => {
  let pool;
  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 2 });
    pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); c.query("SET time_zone = '+00:00'"); });
    for (const t of TABLES) {
      await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
      await pool.query(createTableDdl(t));
    }
  });
  afterAll(async () => {
    if (pool) {
      for (const t of TABLES) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
      await pool.end();
    }
  });
  beforeEach(async () => {
    for (const t of TABLES) await pool.query(`DELETE FROM \`${t}\``);
    fieldDefService.bump();   // the def cache is per process
  });

  const insertRun = (id, wf, ageSql, vars, init = {}) => pool.query(
    `INSERT INTO workflow_executions (id, workflow_id, status, init_data, variables, created_at)
     VALUES (?, ?, 'completed', ?, ?, NOW() - INTERVAL ${ageSql})`,
    [id, wf, JSON.stringify({ body: { contact: {}, payload: { message: `msg ${id}` } }, ...init }), JSON.stringify(vars)]);
  let logId = 0;
  const logStage = (caseId, tpl, key, ageSql) => pool.query(
    `INSERT INTO case_stage_log (id, case_id, template_id, stage_key, case_stage, entered_at)
     VALUES (?, ?, ?, ?, 'Open', NOW() - INTERVAL ${ageSql})`, [++logId, caseId, tpl, key]);
  const addCase = (id, over = {}) => pool.query(
    'INSERT INTO cases (case_id, case_status, case_stage, case_type, pipeline_phase) VALUES (?, ?, ?, ?, ?)',
    [id, over.status || 'Lead', over.stage || 'Open', 'Bankruptcy', over.phase || 'intake']);
  let relId = 0;
  const addContact = async (id, name, caseId, type = 'Primary') => {
    await pool.query('INSERT INTO contacts (contact_id, contact_name, contact_phone, contact_email) VALUES (?, ?, ?, ?)',
      [id, name, '3135550' + String(id).padStart(3, '0'), `c${id}@example.test`]);
    await pool.query('INSERT INTO case_relate (case_relate_id, case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, ?, ?)',
      [++relId, caseId, id, type]);
  };

  async function world() {
    await pool.query("INSERT INTO pipeline_templates (id, name, role, active) VALUES (1, 'Intake', 'intake', 1), (2, 'Chapter 7', 'case', 1)");
    await pool.query(`INSERT INTO pipeline_stages (id, template_id, stage_number, stage_key, internal_label, lane, is_terminal, active) VALUES
      (1, 1, 1, 'lead', 'Lead', 'main', 0, 1), (2, 1, 2, 'consult_booked', 'Consult booked', 'main', 0, 1),
      (3, 1, 9, 'no_show', 'No show', 'offramp', 0, 1), (4, 1, 10, 'dead_lead', 'Dead lead', 'offramp', 1, 1),
      (5, 2, 1, 'docs', 'Collecting docs', 'main', 0, 1), (6, 1, 3, 'retired', 'Retired stage', 'main', 0, 0)`);
    await pool.query("INSERT INTO workflows (id, name, active) VALUES (27, 'static site hit', 1), (30, 'other flow', 1)");
    await pool.query("INSERT INTO calendar_item_types (type_key, label, kind) VALUES ('iss', 'Initial Strategy Session', 'meeting')");
    await pool.query("INSERT INTO app_settings (`key`, `value`) VALUES ('lead_workflow_ids', '27')");
  }

  test('two sources merged: runs of the configured workflow, and first-time intake entrants in the window', async () => {
    await world();
    // WEB: a lead run + its case, entered intake with the run
    await insertRun(101, 27, '2 DAY', { lead_name: 'Web Lead', lead_email: 'web@example.test', lead_case_id: 'WEB00001', spam_final: 'no', lead_site_short: 'MDBL' });
    await addCase('WEB00001'); await addContact(11, 'Web Lead', 'WEB00001');
    await logStage('WEB00001', 1, 'lead', '2 DAY');
    // BOOK: no run; entered 5 days ago, booked since; a Secondary with a LOWER contact id must not be picked
    await addCase('BOOK0001', { status: 'Booked' });
    await addContact(5, 'Spouse', 'BOOK0001', 'Secondary'); await addContact(12, 'Booker', 'BOOK0001');
    await logStage('BOOK0001', 1, 'lead', '5 DAY'); await logStage('BOOK0001', 1, 'consult_booked', '4 DAY');
    await pool.query(`INSERT INTO appts (appt_id, appt_case_id, type_key, appt_type, appt_status, appt_date, appt_source)
      VALUES (1, 'BOOK0001', 'iss', 'x', 'Scheduled', '2099-01-05 14:30:00', 'calendly'),
             (2, 'BOOK0001', NULL, 'Old call', 'No Show', '2001-01-05 09:00:00', NULL)`);
    // OLD: first entered intake 40 days ago, moved again yesterday → not a new lead in a 30-day window
    await addCase('OLD00001'); await logStage('OLD00001', 1, 'lead', '40 DAY'); await logStage('OLD00001', 1, 'no_show', '1 DAY');
    // CONV: entered intake 10 days ago, now on the Chapter 7 template
    await addCase('CONV0001', { phase: 'case', status: 'Retained' });
    await logStage('CONV0001', 1, 'lead', '10 DAY'); await logStage('CONV0001', 2, 'docs', '3 DAY');
    // CASEONLY: only ever on template 2 → never an entrant
    await addCase('CASE0002', { phase: 'case' }); await logStage('CASE0002', 2, 'docs', '2 DAY');
    // DEAD: a same-second tie — the higher log id is "latest" (stored first, so storage order cannot fake it)
    await addCase('DEAD0001');
    await pool.query(`INSERT INTO case_stage_log (id, case_id, template_id, stage_key, case_stage, entered_at) VALUES
      (902, 'DEAD0001', 1, 'dead_lead', 'Closed', NOW() - INTERVAL 6 DAY), (901, 'DEAD0001', 1, 'lead', 'Open', NOW() - INTERVAL 6 DAY)`);
    // DROP: screened out, own workflow mint active; an SU link naming the run is not its button
    await insertRun(102, 27, '3 DAY', { lead_name: 'Drop', lead_email: 'drop@example.test', spam_final: 'yes', ai_reason_text: 'vendor pitch' });
    await pool.query(`INSERT INTO cta_links (id, token, name, prompt, options, mode, expires_at, status, mint_source, source_execution_id, minted_by) VALUES
      (1, 'TOKOWN', 'n', 'p', ?, 'once', NOW() + INTERVAL 20 DAY, 'active', 'workflow', 102, 0),
      (2, 'TOKSU', 'n', 'p', ?, 'once', NOW() + INTERVAL 300 DAY, 'disabled', 'su', 102, 6)`,
    [JSON.stringify([{ value: 'not_spam', label: 'Not spam', plan: [] }]), JSON.stringify([{ value: 'x', label: 'x', plan: [] }])]);
    // out of the run window, and another workflow
    await insertRun(103, 27, '31 DAY', { lead_name: 'Too Old', lead_email: 'old@example.test', spam_final: 'yes' });
    await insertRun(104, 30, '1 DAY', { lead_name: 'Other Flow', lead_email: 'of@example.test', spam_final: 'yes' });

    const out = await svc.getLeads(pool, { days: 30 });
    const by = Object.fromEntries(out.rows.map((r) => [r.key, r]));
    expect(Object.keys(by).sort()).toEqual(['case:BOOK0001', 'case:CONV0001', 'case:DEAD0001', 'case:WEB00001', 'run:102']);
    expect(out).toMatchObject({ days: 30, template: { id: 1, name: 'Intake' }, truncated: false,
      setup: { intake_template: true, lead_workflows: true }, workflows: [{ id: 27, name: 'static site hit' }] });
    expect(out.counts).toMatchObject({ all: 5, open: 1, booked: 1, converted: 1, closed: 1, dropped: 1 });

    expect(by['case:WEB00001']).toMatchObject({ channel: 'web_form', status: 'open', message: 'msg 101', channel_detail: 'MDBL',
      name: 'Web Lead', email: 'c11@example.test', contact: { id: 11 }, stage: { key: 'lead', label: 'Lead', template_id: 1, days: 2 } });
    expect(by['case:BOOK0001']).toMatchObject({ channel: 'booking', status: 'booked', contact: { id: 12, name: 'Booker' },
      stage: { key: 'consult_booked', label: 'Consult booked' },
      next_appt: { type: 'Initial Strategy Session', date: '2099-01-05 14:30:00', status: 'Scheduled' },
      last_appt: { type: 'Old call', date: '2001-01-05 09:00:00', status: 'No Show' } });
    expect(by['case:CONV0001']).toMatchObject({ status: 'converted', stage: { key: 'docs', label: 'Collecting docs', template_id: 2, template_name: 'Chapter 7' } });
    expect(by['case:DEAD0001']).toMatchObject({ status: 'closed', stage: { key: 'dead_lead', lane: 'offramp', terminal: true } });
    expect(by['run:102']).toMatchObject({ status: 'dropped', reentry: { execution_id: 102, state: 'active', can: true },
      screening: { verdict: 'yes', reasons: 'vendor pitch' } });
    // newest first
    expect(out.rows.map((r) => r.key)[0]).toBe('case:WEB00001');
    // the Move menu's stages: active ones only, per template, lane and terminal as booleans
    expect(out.stages[1].map((s) => s.stage_key)).toEqual(['lead', 'consult_booked', 'no_show', 'dead_lead']);
    expect(out.stages[1][3]).toEqual({ stage_key: 'dead_lead', label: 'Dead lead', lane: 'offramp', terminal: true });
    expect(out.stages[2]).toEqual([{ stage_key: 'docs', label: 'Collecting docs', lane: 'main', terminal: false }]);

    // a 7-day window: BOOK (5 d) and WEB stay, CONV (10 d) and nothing older
    const week = await svc.getLeads(pool, { days: 7 });
    expect(week.rows.map((r) => r.key).sort()).toEqual(['case:BOOK0001', 'case:DEAD0001', 'case:WEB00001', 'run:102']);
  });

  test('nothing configured: no setting and no intake template → the setup flags and an empty list', async () => {
    await insertRun(201, 27, '1 DAY', { lead_name: 'X', lead_email: 'x@example.test', spam_final: 'yes' });
    const out = await svc.getLeads(pool, {});
    expect(out).toMatchObject({ days: 30, template: null, rows: [], workflows: [],
      setup: { intake_template: false, lead_workflows: false } });
    expect(out.counts.all).toBe(0);
  });

  test('lead_channel_field: the stored value is the channel; a missing column, a retired def and a bad key fall back to derived', async () => {
    await world();
    await addCase('PHON0001'); await logStage('PHON0001', 1, 'lead', '2 DAY');
    await addCase('HAND0001'); await logStage('HAND0001', 1, 'lead', '3 DAY');
    await pool.query(`UPDATE cases SET custom = JSON_OBJECT('cf_intake_channel', 'phone') WHERE case_id = 'PHON0001'`);
    await pool.query(`INSERT INTO field_defs (id, entity, field_key, label, field_type, options, active) VALUES
      (1, 'case', 'cf_intake_channel', 'Intake channel', 'select', ?, 1)`,
    [JSON.stringify([{ value: 'web_form', label: 'Website' }, { value: 'phone', label: 'Phone call' }])]);
    const read = async () => {
      fieldDefService.bump();
      const out = await svc.getLeads(pool, { days: 30 });
      return { field: out.channel_field, channels: out.channels, by: Object.fromEntries(out.rows.map((r) => [r.key, [r.channel, r.channel_label]])) };
    };
    // The schema file follows the live DB, so `cases` may already carry this
    // firm's channel column: drop it to stand at "def created, column not yet".
    const hasCol = async () => (await pool.query(
      "SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND COLUMN_NAME = 'cf_intake_channel'"))[0][0].n > 0;
    const shipped = await hasCol();
    if (shipped) await pool.query('ALTER TABLE cases DROP COLUMN `cf_intake_channel`');
    const derived = { field: null, channels: [{ value: 'staff_entered', label: 'Staff-entered' }], by: { 'case:PHON0001': ['staff_entered', 'Staff-entered'], 'case:HAND0001': ['staff_entered', 'Staff-entered'] } };

    expect(await read()).toEqual(derived);                                   // no setting
    await pool.query("INSERT INTO app_settings (`key`, `value`) VALUES ('lead_channel_field', 'cf_intake_channel')");

    // the def is active but the virtual column does not exist yet → derived, and the page still answers
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await read()).toEqual({ ...derived, field: { key: 'cf_intake_channel', label: 'Intake channel' } });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cf_intake_channel.*no column/));
    warn.mockRestore();

    await pool.query("ALTER TABLE cases ADD COLUMN `cf_intake_channel` varchar(255) GENERATED ALWAYS AS (json_value(`custom`, '$.cf_intake_channel' returning char(255))) VIRTUAL");
    try {
      expect(await read()).toEqual({ field: { key: 'cf_intake_channel', label: 'Intake channel' },
        channels: [{ value: 'phone', label: 'Phone call' }, { value: 'staff_entered', label: 'Staff-entered' }],
        by: { 'case:PHON0001': ['phone', 'Phone call'], 'case:HAND0001': ['staff_entered', 'Staff-entered'] } });

      await pool.query('UPDATE field_defs SET active = 0');                 // retired
      expect(await read()).toEqual(derived);
      await pool.query('UPDATE field_defs SET active = 1');
      // a hand-written def row whose key is a REAL column: the key shape, not the registry, keeps it out of the SELECT
      await pool.query("INSERT INTO field_defs (id, entity, field_key, label, field_type, active) VALUES (2, 'case', 'case_status', 'Sneaky', 'text', 1)");
      for (const bad of ['case_status', 'cf_nope', 'cf_x`; DROP TABLE cases; --']) {
        await pool.query("UPDATE app_settings SET `value` = ? WHERE `key` = 'lead_channel_field'", [bad]);
        expect(await read()).toEqual(derived);
      }
    } finally {
      if (!shipped && await hasCol()) await pool.query('ALTER TABLE cases DROP COLUMN `cf_intake_channel`');
    }
  });

  test('a run whose lead case entered intake before the window still shows, enriched from the case', async () => {
    await world();
    await addCase('BACK0001'); await addContact(21, 'Came Back', 'BACK0001');
    await logStage('BACK0001', 1, 'lead', '80 DAY');
    await insertRun(301, 27, '1 DAY', { lead_name: 'Came Back', lead_email: 'cb@example.test', lead_case_id: 'BACK0001', spam_final: 'no' });
    const out = await svc.getLeads(pool, { days: 7 });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ key: 'case:BACK0001', channel: 'web_form', contact: { id: 21 }, stage: { key: 'lead', days: 80 } });
  });
});
