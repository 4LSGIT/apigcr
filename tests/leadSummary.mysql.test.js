// tests/leadSummary.mysql.test.js
//
// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds workflow_executions, cases, cta_links and app_settings).
// lead_summary's three reads on the real engine, with the four tables built
// from their CREATE TABLE in ref/database.sql (so a column change in the
// schema reaches this twin) and the production session shape (UTC, relaxed
// sql_mode, mysql2 timezone 'Z'):
//   - the window: created_at >= NOW() - INTERVAL ? DAY, judged by the engine,
//     at both edges; another workflow's runs never appear
//   - JSON columns arrive parsed and classify as the unit tests assume
//   - cases IN (?) with an array param; the lead's live status renders
//   - cta_links: only the run's OWN mint (mint_source = 'workflow') becomes
//     its button — an SU link naming the same execution never does;
//     expires_at comes back as a Date and an expired link offers no button
//   - lead_summary_to is read from app_settings
//
// Run:  YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_lead_summary_test npx jest tests/leadSummary.mysql.test.js
'use strict';

jest.mock('../lib/firmConfig', () => ({
  ...jest.requireActual('../lib/firmConfig'),
  cfg: jest.fn((k) => (k === 'email_automations' ? 'auto@firm.test'
    : k === 'app_url' ? 'https://app.firm.test' : null)),
}));
jest.mock('../services/emailService', () => ({
  ...jest.requireActual('../services/emailService'),
  sendEmail: jest.fn(async () => ({ messageId: '<m@test>' })),
}));

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const emailService = require('../services/emailService');
const fns = require('../lib/internal_functions/leadSummary');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadSummary.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

// Production's sql_mode (ref/INFRA_GCP.md §7): no STRICT_TRANS_TABLES.
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['workflow_executions', 'cases', 'cta_links', 'app_settings'];

function createTableDdl(table) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\` `));
  if (start < 0) throw new Error(`${table} missing from ref/database.sql`);
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('lead_summary on the real engine', () => {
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
    emailService.sendEmail.mockClear();
  });

  const insertRun = (id, wf, ageSql, vars, init = {}) => pool.query(
    `INSERT INTO workflow_executions (id, workflow_id, status, init_data, variables, created_at)
     VALUES (?, ?, 'completed', ?, ?, NOW() - INTERVAL ${ageSql})`,
    [id, wf, JSON.stringify({ body: { contact: {}, payload: { message: `msg ${id}` } }, ...init }), JSON.stringify(vars)]);
  const leadVars = (id) => ({ lead_name: `Lead ${id}`, lead_email: `l${id}@example.test`, lead_site_short: 'MDBL', ai_spam: 'no', lead_case_id: `CASE${id}`, contact_action: 'created' });
  const dropVars = (id) => ({ lead_name: `Drop ${id}`, lead_email: `d${id}@example.test`, lead_site_short: 'LSG', ai_spam: 'yes', ai_reason_text: 'vendor pitch' });
  const insertCta = (execId, token, mintSource, expiresSql, status = 'active') => pool.query(
    `INSERT INTO cta_links (token, name, prompt, options, mode, expires_at, status, mint_source, source_execution_id, minted_by)
     VALUES (?, 'WF27 not-spam re-entry', 'p', ?, 'once', NOW() + INTERVAL ${expiresSql}, ?, ?, ?, 0)`,
    [token, JSON.stringify([{ value: 'not_spam', label: 'Not spam - re-run intake', plan: [] }]), status, mintSource, execId]);

  test('window edges, workflow filter, parsed JSON, case status, own-mint button, setting', async () => {
    await insertRun(101, 27, '2 DAY', leadVars(101));
    await insertRun(102, 27, '167 HOUR', dropVars(102));                 // 6 d 23 h: just inside
    await insertRun(103, 27, '169 HOUR', leadVars(103));                 // 7 d 1 h: just outside
    await insertRun(104, 30, '1 DAY', leadVars(104));                     // another workflow
    await pool.query("INSERT INTO cases (case_id, case_status, case_stage) VALUES ('CASE101', 'Consult booked', 'Open'), ('CASE103', 'Lead', 'Open')");
    await insertCta(102, 'TOKENOWNMINT', 'workflow', '20 DAY');
    await insertCta(102, 'TOKENSULINK', 'su', '300 DAY');                  // names the run, is not its button
    await pool.query("INSERT INTO app_settings (`key`, `value`) VALUES ('lead_summary_to', 'ss@example.test,  rg@example.test')");

    const out = (await fns.lead_summary({ workflow_id: 27, days: 7, dry_run: true }, pool)).output;
    expect(out).toMatchObject({ submissions: 2, leads: 1, dropped: 1, dropped_open: 1, to: 'ss@example.test, rg@example.test' });
    expect(out.html).toContain('Lead 101');
    expect(out.html).toContain('Drop 102');
    expect(out.html).not.toMatch(/Lead 103|Lead 104/);
    expect(out.html).toContain('status: <strong style="color:#111827;">Consult booked</strong>');
    expect(out.html).toContain('/c/TOKENOWNMINT/not_spam');
    expect(out.html).not.toContain('TOKENSULINK');
    expect(out.html).toContain('href="https://app.firm.test/?case=CASE101"');
  });

  test('days=1 narrows the window on the engine; an empty window still builds', async () => {
    await insertRun(201, 27, '2 DAY', leadVars(201));
    await insertRun(202, 27, '20 HOUR', leadVars(202));
    const out = (await fns.lead_summary({ workflow_id: 27, days: 1, to: 'x@example.test', dry_run: true }, pool)).output;
    expect(out).toMatchObject({ submissions: 1, leads: 1 });
    expect(out.html).toContain('Lead 202');
    const none = (await fns.lead_summary({ workflow_id: 99, days: 7, to: 'x@example.test', dry_run: true }, pool)).output;
    expect(none).toMatchObject({ submissions: 0, leads: 0, dropped: 0 });
  });

  test('an expired or used own-mint link offers no button', async () => {
    await insertRun(301, 27, '1 DAY', dropVars(301));
    await insertRun(302, 27, '1 DAY', dropVars(302));
    await insertCta(301, 'TOKENEXPIRED', 'workflow', '-1 HOUR');
    await insertCta(302, 'TOKENUSEDUP', 'workflow', '20 DAY', 'used');
    const out = (await fns.lead_summary({ workflow_id: 27, to: 'x@example.test', dry_run: true }, pool)).output;
    expect(out).toMatchObject({ dropped: 2, dropped_open: 0 });
    expect(out.html).not.toMatch(/TOKENEXPIRED|TOKENUSEDUP/);
    expect(out.html).toMatch(/re-entry button has expired/);
    expect(out.html).toMatch(/re-entry button was already used/);
  });

  test('a real send goes to each lead_summary_to address', async () => {
    await insertRun(401, 27, '1 DAY', leadVars(401));
    await pool.query("INSERT INTO app_settings (`key`, `value`) VALUES ('lead_summary_to', 'ss@example.test')");
    const out = (await fns.lead_summary({ workflow_id: 27 }, pool)).output;
    expect(out).toMatchObject({ sent: true, to: 'ss@example.test' });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailService.sendEmail.mock.calls[0][1]).toMatchObject({ to: 'ss@example.test', from: 'auto@firm.test' });
  });
});
