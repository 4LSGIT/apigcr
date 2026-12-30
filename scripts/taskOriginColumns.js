#!/usr/bin/env node
// scripts/taskOriginColumns.js
//
/**
 * Migadu-native T1 — where a task was made FROM: tasks.task_origin_type and
 * tasks.task_origin_id, separate from the task's one link.
 * Record: ref/migrations/2026-12-30_task_origin.sql (the same statements).
 *
 *   1. ALTER TABLE tasks ADD COLUMN task_origin_type …, ADD COLUMN task_origin_id …,
 *        ALGORITHM=INSTANT                      (metadata only: no copy, no rebuild)
 *   2. ALTER TABLE tasks ADD INDEX idx_tasks_origin (task_origin_type, task_origin_id),
 *        ALGORITHM=INPLACE, LOCK=NONE           (reads and writes keep running)
 *
 * Each statement names its algorithm, so MySQL refuses rather than copy the
 * table. Every existing row keeps NULL in both; no row is written. No foreign
 * key: a pruned message leaves a dangling id, which readers find nothing by.
 *
 *   node scripts/tenants.js migrate scripts/taskOriginColumns.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/taskOriginColumns.js --apply
 *
 * DEPLOY ORDER: this first, then the backend. A backend that came first fails
 * (500, nothing written) every task made from Comms, and every other
 * POST /api/tasks with link_type 'email': that link implies the origin, so the
 * INSERT names the columns. Every read of a mail or phone list, and of an open
 * message or conversation, logs a [taskOrigin] warning and shows no tasks. Every
 * other task read and write names neither column.
 *
 * ONE connection, lock_wait_timeout 5, no app module. A rerun does only what is
 * left. A column or index of another shape or comment is a NO-GO, never
 * altered. Ends on ONE GO / NO-GO line.
 */
'use strict';

const path = require('path');

const TABLE = 'tasks';
const INDEX = 'idx_tasks_origin';
const COLUMNS = Object.freeze([
  {
    name: 'task_origin_type', after: 'task_link_id',
    ddl: 'varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL DEFAULT NULL', shape: 'varchar(10)|YES|NULL|utf8mb4_general_ci',
    comment: 'What the task was made FROM in Comms (task_origin_id names it): email or phone. NULL = not made from a message. Separate from task_link_type / task_link_id, which say what the task is about and can be changed; this pair is written once, at the INSERT. App-validated (services/taskOriginService.js)',
  },
  {
    name: 'task_origin_id', after: 'task_origin_type',
    ddl: 'bigint unsigned NULL DEFAULT NULL', shape: 'bigint unsigned|YES|NULL|null',
    comment: 'email: mail_messages.id. phone: phone_event_log.id of the newest text or call the conversation showed when the task was made; the conversation is that row\'s line_number and other_party. No FK: the message may be pruned, and the task stays',
  },
]);
const lit = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
/** The first statement, adding only the columns named. */
const addColumnsSql = (cols = COLUMNS) => `ALTER TABLE \`${TABLE}\`\n${cols.map((c) => `  ADD COLUMN \`${c.name}\` ${c.ddl}\n    COMMENT ${lit(c.comment)}\n    AFTER \`${c.after}\``).join(',\n')},\n  ALGORITHM=INSTANT`;
const ADD_INDEX_SQL = `ALTER TABLE \`${TABLE}\`\n  ADD INDEX \`${INDEX}\` (${COLUMNS.map((c) => `\`${c.name}\``).join(', ')}),\n  ALGORITHM=INPLACE, LOCK=NONE`;

/** { missing: columns to add, index: present?, fixed: everything that must not change }. Throws on a state this script did not make. */
async function state(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, LOWER(COLUMN_TYPE) AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            COLLATION_NAME AS coll, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  const names = cols.map((c) => c.name);
  for (const need of ['task_id', 'task_status', 'task_to', 'task_link_type', 'task_link_id', 'task_action_token']) {
    if (!names.includes(need)) throw new Error(`${TABLE} has no ${need} here: not the expected table`);
  }
  const missing = [];
  for (const want of COLUMNS) {
    const c = cols.find((x) => x.name === want.name);
    if (!c) { missing.push(want); continue; }
    const shape = `${c.type}|${c.nullable}|${c.dflt === null ? 'NULL' : c.dflt}|${c.coll || null}`;
    if (shape !== want.shape) throw new Error(`${TABLE}.${want.name} is ${shape}, expected ${want.shape}`);
    if (c.comment !== want.comment) throw new Error(`${TABLE}.${want.name} has another comment:\n  ${c.comment}`);
  }
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nu, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col, SUB_PART AS part
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [TABLE]);
  const mine = idx.filter((i) => i.name === INDEX).map((i) => `${i.col}:${Number(i.nu)}:${i.part}`).join(',');
  const want = COLUMNS.map((c) => `${c.name}:1:null`).join(',');
  if (mine && mine !== want) throw new Error(`index ${INDEX} is (${mine}), expected (${want})`);
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, ACTION_STATEMENT AS body
       FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME`, [TABLE]);
  return {
    missing,
    index: !!mine,
    fixed: [
      ...cols.filter((c) => !COLUMNS.some((w) => w.name === c.name)).map((c) => `${c.name}|${c.type}|${c.nullable}|${c.dflt}|${c.extra}|${c.coll}|${c.comment}`),
      ...idx.filter((i) => i.name !== INDEX).map((i) => `${i.name}:${Number(i.nu)}:${i.seq}:${i.col}:${i.part}`),
      ...trg.map((t) => `${t.name}|${t.timing}|${t.event}|${t.body}`),
    ].join('\n'),
  };
}

async function run(conn, { apply = false, say = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const done = before.missing.length === 0 && before.index;
  say(`${TABLE}: columns to add: ${before.missing.map((c) => c.name).join(', ') || 'none'}; index ${INDEX}: ${before.index ? 'present' : 'to add'}`);
  if (done) { say('\nGO — the columns and the index are in place as expected; nothing to do.'); return { ok: true, changed: [] }; }
  if (!apply) { say('\nGO — CHECK passed, nothing written. --apply adds what is named above and nothing else.'); return { ok: true, changed: [] }; }
  const changed = [];
  if (before.missing.length) {
    await conn.query(addColumnsSql(before.missing));
    changed.push(...before.missing.map((c) => c.name));
    say(`  ✓ ${before.missing.map((c) => c.name).join(', ')} added (INSTANT)`);
  }
  if (!before.index) {
    await conn.query(ADD_INDEX_SQL);
    changed.push(INDEX);
    say(`  ✓ ${INDEX} added (INPLACE, LOCK=NONE)`);
  }
  const after = await state(conn);
  if (after.missing.length || !after.index) throw new Error(`after the ALTERs something is still absent: ${[...after.missing.map((c) => c.name), after.index ? null : INDEX].filter(Boolean).join(', ')}`);
  if (after.fixed !== before.fixed) throw new Error(`something else on ${TABLE} changed:\nwas\n${before.fixed}\nnow\n${after.fixed}`);
  say('\nGO — the columns, their comments and the index are in place; nothing else changed.');
  return { ok: true, changed };
}

module.exports = { run, state, COLUMNS, INDEX, addColumnsSql, ADD_INDEX_SQL };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  if (argv.some((a) => a !== '--apply') || argv.length > 1) {
    console.log(`Unknown arguments: ${argv.join(' ')}\n\nNO-GO — pass nothing (CHECK) or --apply. Nothing was changed.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password == null) throw new Error('missing env var "password" (is .env present?)');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply: argv.length === 1 });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
