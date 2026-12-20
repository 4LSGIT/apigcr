// tests/caseyCardNames.mysql.test.js — Casey v2 S8: the names resolver's and
// the preview's SQL on a REAL MySQL 8.4 (own *_test DB; gated on
// YC_TEST_MYSQL_URL, skipped otherwise):
//
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_casey_names_test \
//     npx jest tests/caseyCardNames.mysql.test.js --runInBand
//
// What the unit suites (answered by regex) cannot prove: the predicates and the
// row types as the engine returns them — `cases.case_id` is utf8mb4_general_ci,
// so a body's `mkkhp4ax` finds row `MKKHP4AX` and the card must say so (review
// r1); the `IN (…)` lists with mixed string / number ids; `active = 1 AND
// current_version > 0`; `workflow_steps … version = ?`; the type-row check. The
// tables are built here with the production column types and collation for
// the columns read (ref/database.sql), nothing more. Own DB: never share it
// with another twin (each drops and rebuilds what it touches).
'use strict';

const mysql = require('mysql2/promise');
const N = require('../lib/caseyCardNames');
const P = require('../lib/caseyCardPreview');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[caseyCardNames.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const CI = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci';

suite('casey card names + preview — real engine', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const step = (o) => ({ step_no: 1, method: 'POST', path: '/api/tasks', body: null, path_sent: null, body_sent: null, status: 'pending', ...o });

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false });
    pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); });
    for (const t of ['cases', 'contacts', 'users', 'mailboxes', 'phone_lines', 'sequence_templates', 'sequence_template_types', 'workflows', 'workflow_steps']) await q(`DROP TABLE IF EXISTS ${t}`);
    await q(`CREATE TABLE cases (case_id varchar(20) ${CI} NOT NULL PRIMARY KEY, case_caption varchar(255) ${CI} DEFAULT NULL, case_number_full varchar(50) ${CI} DEFAULT NULL)`);
    await q(`CREATE TABLE contacts (contact_id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, contact_name varchar(255) ${CI} DEFAULT NULL, contact_kind enum('person','org') ${CI} NOT NULL DEFAULT 'person', contact_ssn varchar(20) ${CI} DEFAULT NULL)`);
    await q(`CREATE TABLE users (user tinyint NOT NULL PRIMARY KEY, user_name varchar(20) ${CI} NOT NULL)`);
    await q(`CREATE TABLE mailboxes (id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, address varchar(255) ${CI} NOT NULL, display_name varchar(128) ${CI} DEFAULT NULL)`);
    await q(`CREATE TABLE phone_lines (id tinyint unsigned NOT NULL PRIMARY KEY, phone_number char(10) ${CI} NOT NULL, display_name varchar(50) ${CI} DEFAULT NULL)`);
    await q(`CREATE TABLE sequence_templates (id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, name varchar(100) ${CI} NOT NULL, type varchar(50) ${CI} DEFAULT NULL, active tinyint(1) NOT NULL DEFAULT 1, current_version int NOT NULL DEFAULT 0)`);
    await q(`CREATE TABLE sequence_template_types (type varchar(50) ${CI} NOT NULL PRIMARY KEY, active tinyint(1) NOT NULL DEFAULT 1)`);
    await q(`CREATE TABLE workflows (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, name varchar(100) ${CI} NOT NULL, active tinyint(1) NOT NULL DEFAULT 1, current_version int NOT NULL DEFAULT 0, draft_version int DEFAULT NULL)`);
    await q(`CREATE TABLE workflow_steps (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, workflow_id int NOT NULL, step_number int NOT NULL, type enum('webhook','internal_function','custom_code') ${CI} NOT NULL, label varchar(100) ${CI} DEFAULT NULL, config json NOT NULL, version int NOT NULL DEFAULT 0)`);
    await q(`INSERT INTO cases VALUES ('MKKHP4AX', 'In re Jeffrey I. Rosenberg', '26-52012-prh'), ('s7Neioty', NULL, NULL)`);
    await q(`INSERT INTO contacts (contact_id, contact_name, contact_kind, contact_ssn) VALUES (4351, 'Heath D. Schmidt', 'person', '123-45-6789'), (90, 'Acme Lending', 'org', NULL)`);
    await q(`INSERT INTO users VALUES (6, 'Fred Ross'), (1, 'Stuart Sandweiss')`);
    await q(`INSERT INTO mailboxes (id, address, display_name) VALUES (3, 'it@example.test', 'IT'), (4, 'bare@example.test', NULL)`);
    await q(`INSERT INTO phone_lines VALUES (2, '2489654574', 'Shoshana')`);
    await q(`INSERT INTO sequence_template_types VALUES ('no_show', 1), ('old', 0)`);
    await q(`INSERT INTO sequence_templates (id, name, type, active, current_version) VALUES (16, 'No Show — Fallback', 'no_show', 1, 2), (19, 'No Show — Consult', 'no_show', 1, 1), (17, 'No Show — paused', 'no_show', 0, 2), (18, 'No Show — draft only', 'no_show', 1, 0), (20, 'Paused by id', NULL, 0, 3), (21, 'Never published', NULL, 1, 0)`);
    await q(`INSERT INTO workflows (id, name, active, current_version, draft_version) VALUES (4, 'Contact Intake Sequence', 1, 2, 3), (5, 'Never published', 1, 0, 1), (6, 'Inactive', 0, 1, NULL)`);
    await q(`INSERT INTO workflow_steps (workflow_id, step_number, type, label, config, version) VALUES
      (4, 1, 'internal_function', NULL, '{"function_name":"lookup_contact","params":{"contact_id":"{{init.contact_id}}"}}', 2),
      (4, 2, 'internal_function', 'Welcome', '{"function_name":"send_sms","params":{"to":"{{contacts.contact_phone}}","message":"Hi {{contacts.contact_fname}}"}}', 2),
      (4, 1, 'webhook', 'Draft hook', '{"method":"POST","url":"https://x.test/h"}', 3),
      (4, 1, 'custom_code', 'Old', '{"code":"return 1;"}', 1),
      (6, 1, 'internal_function', NULL, '{"function_name":"noop","params":{}}', 1)`);
  });
  afterAll(async () => { await pool.end(); });

  test('names: one IN query per kind over mixed ids; the case id matched the way the route finds it (general_ci) and kept as written; a missing row is null; name columns only (the SSN never read)', async () => {
    const card = { id: 1, status: 'proposed', steps: [
      step({ path: '/api/cases/mkkhp4ax/notes', body: JSON.stringify({ contact_id: '4351', link_type: 'case', link_id: 'S7NEIOTY', about_type: 'contact', about_id: 90, appt_with: 6, mailbox_id: 4, line_id: 2 }) }),
      step({ step_no: 2, path: '/api/tasks', body: JSON.stringify({ to: 1, task_link_type: 'case', task_link_id: 'NOPE1234', user_id: 99 }) }),
    ] };
    const out = await N.withNames(pool, card);
    expect(out.steps[0].names).toEqual([
      { kind: 'case', label: 'Case', id: 'mkkhp4ax', name: 'In re Jeffrey I. Rosenberg · 26-52012-prh', from: 'path' },
      { kind: 'contact', label: 'Contact', id: 4351, name: 'Heath D. Schmidt', from: 'contact_id' },
      { kind: 'user', label: 'User', id: 6, name: 'Fred Ross', from: 'appt_with' },
      { kind: 'mailbox', label: 'Mailbox', id: 4, name: 'bare@example.test', from: 'mailbox_id' },
      { kind: 'line', label: 'Phone line', id: 2, name: 'Shoshana (248) 965-4574', from: 'line_id' },
      { kind: 'case', label: 'Case', id: 'S7NEIOTY', name: '(no caption) · no case number', from: 'link_id' },
      { kind: 'contact', label: 'Contact', id: 90, name: 'Acme Lending (organization)', from: 'about_id' },
    ]);
    expect(out.steps[1].names).toEqual([
      { kind: 'user', label: 'User', id: 99, name: null, from: 'user_id' },
      { kind: 'user', label: 'User', id: 1, name: 'Stuart Sandweiss', from: 'to' },
      { kind: 'case', label: 'Case', id: 'NOPE1234', name: null, from: 'task_link_id' },
    ]);
    const found = await N.lookup(pool, [{ kind: 'contact', id: 4351 }]);
    expect([...found.values()].join(' ')).not.toMatch(/123-45-6789/);
  });

  test('preview predicates: enroll by id — the refusals the route makes before any row (no such, inactive, never published); by type — the type row first, then active AND published candidates only; a workflow start — the version\'s steps, draft on request, the route\'s refusals', async () => {
    const enroll = (body) => step({ path: '/sequences/enroll', body: JSON.stringify(body) });
    expect((await P.previewFor(pool, enroll({ contact_id: 4351, template_id: 77 }))).error).toBe('no sequence template #77: the enroll would be refused');
    expect(await P.previewFor(pool, enroll({ contact_id: 4351, template_id: 20 }))).toMatchObject({ title: 'Paused by id (template #20)', error: 'template #20 is inactive: the enroll would be refused' });
    expect((await P.previewFor(pool, enroll({ contact_id: 4351, template_id: 21 }))).error).toBe('template #21 was never published: the enroll would be refused');
    const byType = await P.previewFor(pool, enroll({ contact_id: 4351, template_type: 'no_show' }));
    expect(byType.error).toBeNull();
    expect(byType.lines.map((l) => l.what)).toEqual(['candidate: No Show — Fallback (template #16)', 'candidate: No Show — Consult (template #19)']);   // 17 inactive and 18 unpublished are not candidates
    expect((await P.previewFor(pool, enroll({ contact_id: 4351, template_type: 'NO_SHOW' }))).error).toBeNull();   // the type column is general_ci too: the engine's `WHERE type = ?` matches it
    expect((await P.previewFor(pool, enroll({ contact_id: 4351, template_type: ' no_show' }))).error).toBe('no sequence type " no_show": the enroll would be refused');
    expect((await P.previewFor(pool, enroll({ contact_id: 4351, template_type: 'old' }))).error).toBe('sequence type "old" is inactive: the enroll would be refused');
    const start = (path, body = {}) => step({ path, body: JSON.stringify(body) });
    const published = await P.previewFor(pool, start('/workflows/4/start'));
    expect(published).toMatchObject({ title: 'Contact Intake Sequence (workflow #4, published v2)', error: null });
    expect(published.lines).toEqual([{ n: 1, when: null, what: 'lookup_contact (contact_id)', skip: null }, { n: 2, when: null, what: 'text to {{contacts.contact_phone}}: Hi {{contacts.contact_fname}}', skip: null }]);
    const draft = await P.previewFor(pool, start('/workflows/4/start/?use_draft=1'));
    expect(draft.title).toBe('Contact Intake Sequence (workflow #4, DRAFT v3)');
    expect(draft.lines).toEqual([{ n: 1, when: null, what: 'webhook POST https://x.test/h', skip: null }]);
    expect((await P.previewFor(pool, start('/workflows/5/start'))).error).toBe('this workflow was never published: the start would be refused');
    expect((await P.previewFor(pool, start('/workflows/6/start?use_draft=1'))).error).toBe('this workflow has no draft to run');
    expect((await P.previewFor(pool, start('/workflows/6/start'))).title).toMatch(/INACTIVE: the start would be refused$/);
    expect((await P.previewFor(pool, start('/workflows/70/start'))).error).toBe('no workflow #70');
  });
});
