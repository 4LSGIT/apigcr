#!/usr/bin/env node
// scripts/brandsBr6dWorkflowLinks.js
//
/**
 * Brands BR6d — a workflow run knows its case and its appointment
 * (ref/BRANDS_DESIGN.md "Workflow steps"). The contact link has existed since
 * slice 4.3 (workflows.default_contact_id_from → workflow_executions.contact_id);
 * this adds the same pair for a case and for an appointment:
 *
 *   1. workflows.default_case_id_from   — the init_data key that holds the case id.
 *   2. workflows.default_appt_id_from   — the init_data key that holds the appointment id.
 *   3. workflow_executions.case_id      — the case this run is about.
 *   4. workflow_executions.appt_id      — the appointment this run is about.
 *   5. KEY idx_wf_exec_case (case_id)   — the case page lists its runs by it.
 *
 * RUNS BEFORE the BR6d code lands (SQL → backend → frontend): that code reads
 * and writes all four columns. Nothing names them before then, and every
 * existing row gets NULL — a run tied to no case and no appointment, exactly
 * as today. Neither table accepts arbitrary columns from an API caller
 * (routes/workflows.js writes fixed lists), so there is no unchecked window.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr6dWorkflowLinks.js            # CHECK — read-only
 *   node scripts/brandsBr6dWorkflowLinks.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds four
 * NULL columns and one index and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach each
 * ALTER. An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. The engine reads and writes workflow_executions on every step.
 *
 * The column adds are ALGORITHM=INSTANT and the index ALGORITHM=INPLACE,
 * LOCK=NONE, so a refused plan fails instead of copying or locking the table
 * (real-engine twin: tests/brandsBr6d.mysql.test.js).
 *
 * Types follow what they point at: cases.case_id is varchar(20), appts.appt_id
 * is int. No FK, by the schema's convention (workflow_executions.contact_id
 * has none either): a run outlives a merged case.
 */
'use strict';

const path = require('path');

const ADD_WF_CASE_KEY = "ADD COLUMN `default_case_id_from` varchar(100) DEFAULT NULL COMMENT 'init_data key holding the case id of a new run (→ workflow_executions.case_id); NULL = runs are tied to no case. Same convention as default_contact_id_from' AFTER `default_contact_id_from`";
const ADD_WF_APPT_KEY = "ADD COLUMN `default_appt_id_from` varchar(100) DEFAULT NULL COMMENT 'init_data key holding the appointment id of a new run (→ workflow_executions.appt_id); NULL = runs are tied to no appointment. Same convention as default_contact_id_from' AFTER `default_case_id_from`";
const ADD_EX_CASE = "ADD COLUMN `case_id` varchar(20) DEFAULT NULL COMMENT 'cases.case_id (FK by convention) this run is about; NULL = none. Stamped when the run is created (explicit, else init_data[workflows.default_case_id_from]) and never changed. Lists the run on the case page; with appt_id it decides the brand and person behind {{firm.*}}, {{brand.*}} and {{staff.*}} in the run''s steps' AFTER `contact_id`";
const ADD_EX_APPT = "ADD COLUMN `appt_id` int DEFAULT NULL COMMENT 'appts.appt_id (FK by convention) this run is about; NULL = none. Stamped when the run is created (explicit, else init_data[workflows.default_appt_id_from]) and never changed. An appointment decides the brand and person of the run''s steps ahead of case_id' AFTER `case_id`";
const CASE_INDEX = 'idx_wf_exec_case';

const SHAPES = {
  'workflows.default_case_id_from': 'varchar(100)',
  'workflows.default_appt_id_from': 'varchar(100)',
  'workflow_executions.case_id': 'varchar(20)',
  'workflow_executions.appt_id': 'int',
};

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLLATION_NAME AS collation
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → true when the column is there and right, false when absent; throws on a wrong shape. */
async function colState(conn, key) {
  const [table, name] = key.split('.');
  const got = await column(conn, table, name);
  if (!got) return false;
  if (got.type !== SHAPES[key] || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`${key} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

/** → true when idx_wf_exec_case is a plain index on (case_id) alone, false when absent; throws otherwise. */
async function indexState(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS col, NON_UNIQUE AS non_unique FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workflow_executions' AND INDEX_NAME = ?
      ORDER BY SEQ_IN_INDEX`, [CASE_INDEX]);
  if (!rows.length) return false;
  if (rows.length !== 1 || rows[0].col !== 'case_id' || Number(rows[0].non_unique) !== 1) {
    throw new Error(`${CASE_INDEX} exists but is not a plain index on (case_id)`);
  }
  return true;
}

async function state(conn) {
  const s = {};
  for (const k of Object.keys(SHAPES)) s[k] = await colState(conn, k);
  s.index = s['workflow_executions.case_id'] ? await indexState(conn) : false;
  return s;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  // The columns the new ones sit beside and point at.
  const wfKey = await column(conn, 'workflows', 'default_contact_id_from');
  if (!wfKey || wfKey.type !== 'varchar(100)') throw new Error('workflows.default_contact_id_from is missing or not varchar(100) — this is not the expected table');
  if (!(await column(conn, 'workflow_executions', 'contact_id'))) throw new Error('workflow_executions.contact_id is missing — this is not the expected table');
  const caseId = await column(conn, 'cases', 'case_id');
  if (!caseId || caseId.type !== 'varchar(20)') throw new Error('cases.case_id is not varchar(20) — workflow_executions.case_id would not match it');
  const apptId = await column(conn, 'appts', 'appt_id');
  if (!apptId || apptId.type !== 'int') throw new Error('appts.appt_id is not int — workflow_executions.appt_id would not match it');
  const [[tbl]] = await conn.query(
    "SELECT TABLE_COLLATION AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workflow_executions'");
  if (!tbl || tbl.c !== caseId.collation) throw new Error(`workflow_executions collates ${tbl && tbl.c}, cases.case_id ${caseId.collation} — a join on case_id would not use the index`);

  const before = await state(conn);
  const [[n]] = await conn.query('SELECT (SELECT COUNT(*) FROM workflows) AS wf, (SELECT COUNT(*) FROM workflow_executions) AS ex');
  for (const k of Object.keys(SHAPES)) log(`${k}: ${before[k] ? 'present' : 'to add'}`);
  log(`${CASE_INDEX}: ${before.index ? 'present' : 'to add'}`);
  log(`(${n.wf} workflows, ${n.ex} runs)`);
  const left = Object.values(before).some((v) => !v);

  if (!apply) {
    log(left
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr6dWorkflowLinks.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!left) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  const steps = [
    ['workflows.default_case_id_from', `ALTER TABLE \`workflows\` ${ADD_WF_CASE_KEY}, ALGORITHM=INSTANT`],
    ['workflows.default_appt_id_from', `ALTER TABLE \`workflows\` ${ADD_WF_APPT_KEY}, ALGORITHM=INSTANT`],
    ['workflow_executions.case_id', `ALTER TABLE \`workflow_executions\` ${ADD_EX_CASE}, ALGORITHM=INSTANT`],
    ['workflow_executions.appt_id', `ALTER TABLE \`workflow_executions\` ${ADD_EX_APPT}, ALGORITHM=INSTANT`],
  ];
  for (const [key, sql] of steps) {
    if (before[key]) continue;
    await conn.query(sql);
    log(`  ✓ added ${key}`);
  }
  if (!before.index) {
    await conn.query(`ALTER TABLE \`workflow_executions\` ADD KEY \`${CASE_INDEX}\` (\`case_id\`), ALGORITHM=INPLACE, LOCK=NONE`);
    log(`  ✓ added ${CASE_INDEX}`);
  }

  // End state, read fresh.
  const after = await state(conn);
  for (const [k, v] of Object.entries(after)) if (!v) throw new Error(`${k === 'index' ? CASE_INDEX : k} is still missing`);
  const [[end]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM workflows) AS wf, (SELECT COUNT(*) FROM workflow_executions) AS ex,
            (SELECT COUNT(*) FROM workflows WHERE default_case_id_from IS NOT NULL OR default_appt_id_from IS NOT NULL) AS wf_set,
            (SELECT COUNT(*) FROM workflow_executions WHERE case_id IS NOT NULL OR appt_id IS NOT NULL) AS ex_set`);
  if (Number(end.wf) !== Number(n.wf)) throw new Error(`workflows row count went from ${n.wf} to ${end.wf}`);
  if (Number(end.ex) < Number(n.ex)) throw new Error(`workflow_executions row count fell from ${n.ex} to ${end.ex}`);
  const fresh = !before['workflows.default_case_id_from'] && !before['workflows.default_appt_id_from']
    && !before['workflow_executions.case_id'] && !before['workflow_executions.appt_id'];
  if (fresh && (Number(end.wf_set) !== 0 || Number(end.ex_set) !== 0)) {
    throw new Error(`${end.wf_set} workflow(s) and ${end.ex_set} run(s) carry a link straight after the columns were added`);
  }
  log(`\nGO — a workflow run can carry its case and appointment (${end.wf} workflows, ${end.ex} runs, none linked yet). Next: tell Claude; the BR6d code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_WF_CASE_KEY, ADD_WF_APPT_KEY, ADD_EX_CASE, ADD_EX_APPT, CASE_INDEX };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.BRANDS_TEST_DB_URL;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('BRANDS_TEST_DB_URL must name a *_test database');
        conn = mysql.createConnection({ uri: testUrl, timezone: 'Z' }).promise();
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) {
          if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        }
        conn = mysql.createConnection({
          host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
        }).promise();
      }
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
