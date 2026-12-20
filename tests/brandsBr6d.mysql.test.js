/**
 * Brands BR6d — scripts/brandsBr6dWorkflowLinks.js on the real engine.
 *
 * `workflows`, `workflow_executions`, `cases` and `appts` are lifted from
 * ref/database.sql as it stands (workflow_executions with the primary key and
 * the four indexes the dump gives it), so this twin proves what a mock cannot:
 * each ADD COLUMN is accepted ALGORITHM=INSTANT, the index ALGORITHM=INPLACE,
 * LOCK=NONE, on the real definitions; the new columns land where the script
 * says, typed like the columns they point at; and a run row still inserts.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds all four tables.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands6d_test npx jest tests/brandsBr6d.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr6dWorkflowLinks');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr6d.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
const NEW = { workflows: ['default_case_id_from', 'default_appt_id_from'], workflow_executions: ['case_id', 'appt_id'] };

/** A table from the dump WITHOUT this migration's columns (the dump gains them once it has run live). */
function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const drop = NEW[table] || [];
  const kept = out.filter((l) => !drop.some((c) => l.trim().startsWith(`\`${c}\``)));
  const close = kept.length - 1;
  kept[close - 1] = kept[close - 1].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}

const names = async (conn, table) => (await conn.query(
  'SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [table]))[0].map((r) => r.n);
const col = async (conn, table, name) => (await conn.query(
  `SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLLATION_NAME k, COLUMN_COMMENT c
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]))[0][0];
const indexes = async (conn) => (await conn.query(
  "SELECT INDEX_NAME i, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workflow_executions' GROUP BY INDEX_NAME ORDER BY INDEX_NAME"))[0].map((r) => `${r.i}(${r.c})`);
const hasNew = async (conn) => {
  const out = [];
  for (const [t, cols] of Object.entries(NEW)) { const n = await names(conn, t); for (const c of cols) if (n.includes(c)) out.push(`${t}.${c}`); }
  return out;
};
const quiet = { log: () => {} };
const TICKS = ['  ✓ added workflows.default_case_id_from', '  ✓ added workflows.default_appt_id_from',
  '  ✓ added workflow_executions.case_id', '  ✓ added workflow_executions.appt_id', '  ✓ added idx_wf_exec_case'];

suite('the workflow link columns on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['workflow_executions', 'workflows', 'cases', 'appts']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(ddl('workflows'));
    await conn.query('ALTER TABLE `workflows` ADD PRIMARY KEY (`id`)');
    await conn.query(ddl('workflow_executions'));
    // The dump keeps a table's keys in its trailing ALTERs; these are workflow_executions'.
    await conn.query('ALTER TABLE `workflow_executions` ADD PRIMARY KEY (`id`), ADD KEY `idx_workflow_status` (`workflow_id`,`status`), ADD KEY `idx_status` (`status`), ADD KEY `idx_wf_exec_contact` (`contact_id`), ADD KEY `idx_wf_exec_created` (`created_at`)');
    await conn.query('ALTER TABLE `workflow_executions` MODIFY `id` bigint NOT NULL AUTO_INCREMENT');
    await conn.query("INSERT INTO workflows (id, name, default_contact_id_from) VALUES (7, 'Old workflow', 'contact_id')");
    await conn.query("INSERT INTO workflow_executions (workflow_id, contact_id, init_data) VALUES (7, 12, JSON_OBJECT('contact_id', 12))");
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('the lift is the tables before the migration', async () => {
    expect(await hasNew(conn)).toEqual([]);
    expect(await indexes(conn)).toEqual(['idx_status(status)', 'idx_wf_exec_contact(contact_id)', 'idx_wf_exec_created(created_at)', 'idx_workflow_status(workflow_id,status)', 'PRIMARY(id)']);
  });

  test('without cases the script refuses, in CHECK and in --apply, and adds nothing', async () => {
    for (const apply of [false, true]) {
      await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/cases\.case_id is not varchar\(20\)/);
    }
    expect(await hasNew(conn)).toEqual([]);
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(ddl('cases'));
    await conn.query(ddl('appts'));
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual([
      'workflows.default_case_id_from: to add', 'workflows.default_appt_id_from: to add',
      'workflow_executions.case_id: to add', 'workflow_executions.appt_id: to add',
      'idx_wf_exec_case: to add', '(1 workflows, 1 runs)',
      '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr6dWorkflowLinks.js --apply',
    ]);
    expect(await hasNew(conn)).toEqual([]);
  });

  test('--apply adds the four columns and the index where it says, typed like what they point at, every row NULL', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(TICKS);
    expect(out[out.length - 1]).toMatch(/^\nGO — a workflow run can carry its case and appointment \(1 workflows, 1 runs, none linked yet\)/);

    const wn = await names(conn, 'workflows');
    expect(wn.slice(wn.indexOf('default_contact_id_from'), wn.indexOf('default_contact_id_from') + 4))
      .toEqual(['default_contact_id_from', 'default_case_id_from', 'default_appt_id_from', 'test_input']);
    const en = await names(conn, 'workflow_executions');
    expect(en.slice(en.indexOf('contact_id'), en.indexOf('contact_id') + 4)).toEqual(['contact_id', 'case_id', 'appt_id', 'status']);

    const caseId = await col(conn, 'cases', 'case_id');
    const apptId = await col(conn, 'appts', 'appt_id');
    expect(await col(conn, 'workflow_executions', 'case_id')).toMatchObject({ t: caseId.t, k: caseId.k, n: 'YES', d: null });
    expect(await col(conn, 'workflow_executions', 'appt_id')).toMatchObject({ t: apptId.t, n: 'YES', d: null });
    const key = await col(conn, 'workflows', 'default_contact_id_from');
    for (const c of NEW.workflows) expect(await col(conn, 'workflows', c)).toMatchObject({ t: key.t, k: key.k, n: 'YES', d: null });
    for (const [t, cols] of Object.entries(NEW)) for (const c of cols) expect((await col(conn, t, c)).c.length).toBeGreaterThan(40);

    expect(await indexes(conn)).toContain('idx_wf_exec_case(case_id)');
    const [[w]] = await conn.query('SELECT name, default_contact_id_from, default_case_id_from, default_appt_id_from FROM workflows WHERE id = 7');
    expect(w).toEqual({ name: 'Old workflow', default_contact_id_from: 'contact_id', default_case_id_from: null, default_appt_id_from: null });
    const [[e]] = await conn.query('SELECT workflow_id, contact_id, case_id, appt_id, status FROM workflow_executions');
    expect(e).toEqual({ workflow_id: 7, contact_id: 12, case_id: null, appt_id: null, status: 'pending' });
  });

  test('the tables still work: a linked run inserts and is found through the index', async () => {
    await conn.query("UPDATE workflows SET default_case_id_from = 'case_id', default_appt_id_from = 'appt_id' WHERE id = 7");
    await conn.query("INSERT INTO workflow_executions (workflow_id, contact_id, case_id, appt_id) VALUES (7, 12, 'AbC12xyz', 4040)");
    const [rows] = await conn.query("SELECT contact_id, case_id, appt_id FROM workflow_executions WHERE case_id = 'AbC12xyz'");
    expect(rows).toEqual([{ contact_id: 12, case_id: 'AbC12xyz', appt_id: 4040 }]);
    const [plan] = await conn.query("EXPLAIN SELECT id FROM workflow_executions WHERE case_id = 'AbC12xyz'");
    expect(plan[0].key).toBe('idx_wf_exec_case');
  });

  test('a rerun, and a CHECK after it, find nothing left to do and keep the values set since', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    const [[n]] = await conn.query('SELECT COUNT(*) n FROM workflow_executions WHERE case_id IS NOT NULL');
    expect(Number(n.n)).toBe(1);
  });

  test('a half-done run resumes: only what is missing is done', async () => {
    await conn.query('ALTER TABLE workflow_executions DROP KEY idx_wf_exec_case');
    await conn.query('ALTER TABLE workflows DROP COLUMN default_appt_id_from');
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual([TICKS[1], TICKS[4]]);
    const [[w]] = await conn.query('SELECT default_case_id_from FROM workflows WHERE id = 7');
    expect(w.default_case_id_from).toBe('case_id');
  });

  test('a column of the wrong shape, or an index on something else, is refused and left alone', async () => {
    await conn.query('ALTER TABLE workflow_executions MODIFY COLUMN appt_id bigint DEFAULT NULL');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/workflow_executions\.appt_id exists with the wrong shape \(bigint,/);
    expect((await col(conn, 'workflow_executions', 'appt_id')).t).toBe('bigint');
    await conn.query('ALTER TABLE workflow_executions MODIFY COLUMN appt_id int DEFAULT NULL');
    await conn.query('ALTER TABLE workflow_executions DROP KEY idx_wf_exec_case, ADD KEY idx_wf_exec_case (case_id, appt_id)');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/idx_wf_exec_case exists but is not a plain index on \(case_id\)/);
    expect(await indexes(conn)).toContain('idx_wf_exec_case(case_id,appt_id)');
  });
});
