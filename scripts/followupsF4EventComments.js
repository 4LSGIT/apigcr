#!/usr/bin/env node
// scripts/followupsF4EventComments.js
//
/**
 * Follow-ups F4 — the column comments of `followup_events` that F4 made
 * incomplete (ref/FOLLOWUPS_DESIGN.md §13 "As built — F4").
 *
 * F4 writes five new actions (done, snoozed, not_needed, reassigned,
 * task_made) beside restored, as actor user:<users.user>, with their own
 * detail shapes (services/followupActionService.js). This rewrites the three
 * comments and nothing else: same type, collation, nullability, default,
 * position and keys.
 *
 *   node scripts/followupsF4EventComments.js            # CHECK — read-only (default)
 *   node scripts/followupsF4EventComments.js --apply    # rewrite the comments
 *
 * Order does not matter against the F4 backend: a comment is not read by
 * code (CLAUDE.md order still puts it first). One connection,
 * lock_wait_timeout 5 (a comment-only MODIFY still takes the metadata lock).
 * Resumable: a comment that is already the new one is left alone; one that
 * is neither the old nor the new one is refused, not rewritten.
 * Ends on ONE GO / NO-GO line.
 *
 * NOTE: scripts/followupsF2Migrate.js --apply also restates the `action`
 * comment (its F2 text). Rerun after this one, it would put F2's text back;
 * this script's CHECK then says so, and --apply restores F4's.
 *
 * Test override: FOLLOWUPS_F4_TEST_DB_URL (a local *_test database on a port
 * other than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

const TABLE = 'followup_events';
// [column, the definition without its comment, the shape information_schema shows, the comment F1/F2 left, the new one]
const TARGETS = [
  ['actor', 'varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL', 'varchar(16)|NO|NULL',
    'system (the sweep) | cta (a digest button, F6) | user:<users.user> (the page, F4) — app-validated',
    'system (the sweep and triage) | cta (a digest button, F6) | user:<users.user> (a person on the Follow-ups page, F4 — services/followupActionService.js, which also sets followup_items.closed_by on every close it makes). Only system is the machine: scripts/followupsF2Eval.js --retriage re-opens an item only when its LATEST event is actor system, so a person\'s action is never undone — app-validated'],
  ['action', 'varchar(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL', 'varchar(24)|NO|NULL',
    'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1) | triaged | dismissed | no_reply_needed | triage_failed (F2 triage) | restored (F4) — services/followupSweepService.js EVENT_ACTIONS, app-validated',
    'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1) | triaged | dismissed | no_reply_needed | triage_failed (F2 triage) | restored | done | snoozed | not_needed | reassigned | task_made (F4, a person on the Follow-ups page; restored is what F2 triage reads: a restored party is never auto-dropped again) — services/followupSweepService.js EVENT_ACTIONS, app-validated'],
  ['detail', 'json DEFAULT NULL', 'json|YES|NULL',
    'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}',
    'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}; triaged / dismissed / no_reply_needed: {verdict, hash, ai_call_id, kept, model, prompt_version}; triage_failed: {hash, code, why, prompt_version} (F2); done / not_needed: {from_state}; snoozed: {from_state, until}; reassigned: {from, to}; task_made: {from_state, task_id}; restored: {from_state, close_reason, merged_into}, and on the open item a restore folded into {restored_from} (F4)'],
];
const CMD = 'node scripts/followupsF4EventComments.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('FOLLOWUPS_F4_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

/** Everything about the table that must not change, and each target's comment. */
async function state(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  if (!cols.length) throw new Error(`no ${TABLE} table here — this is not the expected database (run the F1 migration first)`);
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [TABLE]);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\``);
  const dflt = (c) => (c.dflt === null ? 'NULL' : c.dflt);
  return {
    shape: cols.map((c) => `${c.name}:${c.type}|${c.nullable}|${dflt(c)}|${c.extra}|${c.pos}|${c.collation}`).join('\n'),
    keys: idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|'),
    rows: Number(n),
    otherComments: cols.filter((c) => !TARGETS.some((t) => t[0] === c.name)).map((c) => `${c.name}:${c.comment}`).join('\n'),
    col: new Map(cols.map((c) => [c.name, { short: `${c.type}|${c.nullable}|${dflt(c)}`, comment: String(c.comment || '') }])),
  };
}

/** Which targets still carry the old comment. Throws on anything unexpected. */
function pending(st) {
  const todo = [];
  for (const [name, , short, oldComment, newComment] of TARGETS) {
    const c = st.col.get(name);
    if (!c) throw new Error(`${TABLE} has no ${name} column — this is not the expected table`);
    if (c.short !== short) throw new Error(`${TABLE}.${name} is ${c.short}, expected ${short} — not rewriting a column of another shape`);
    if (c.comment === newComment) continue;
    if (c.comment !== oldComment) throw new Error(`${TABLE}.${name} has a comment that is neither the F1/F2 one nor F4's — read it before changing it:\n  ${c.comment}`);
    todo.push(name);
  }
  return todo;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  log(`${TABLE}: ${before.rows} row(s); comments to rewrite — ${todo.join(', ') || 'none'}`);
  if (!todo.length) {
    log(`\nGO — the comments of ${TABLE} already describe F4; nothing to do.`);
    return { ok: true, changed: [] };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply rewrites the comment of ${todo.join(', ')} (no other change). Next: ${CMD} --apply`);
    return { ok: true, changed: [] };
  }
  for (const [name, ddl, , , newComment] of TARGETS) {
    if (!todo.includes(name)) continue;
    await conn.query(`ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newComment]);
    const now = await state(conn);
    if (now.shape !== before.shape) throw new Error(`${TABLE} changed shape at ${name}:\nwas\n${before.shape}\nnow\n${now.shape}`);
    if (now.keys !== before.keys) throw new Error(`the keys of ${TABLE} changed at ${name}: were ${before.keys}, now ${now.keys}`);
    if (now.rows !== before.rows) throw new Error(`${TABLE} had ${before.rows} row(s), now ${now.rows}`);
    if (now.otherComments !== before.otherComments) throw new Error(`a comment other than ${name}'s changed`);
    if (now.col.get(name).comment !== newComment) throw new Error(`${TABLE}.${name} comment is not the new one after the ALTER`);
    log(`  ✓ ${name}`);
  }
  const left = pending(await state(conn));
  if (left.length) throw new Error(`still to rewrite after the run: ${left.join(', ')}`);
  log(`\nGO — the comments of ${todo.join(', ')} now describe F4; nothing else changed.`);
  return { ok: true, changed: todo };
}

module.exports = { run, TARGETS, assertTestUrl, pending, state };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  (async () => {
    let conn;
    try {
      const unknown = process.argv.slice(2).filter((a) => a !== '--apply');
      if (unknown.length) throw new Error(`unknown argument ${unknown.join(' ')} — the only stage is --apply`);
      const apply = process.argv.includes('--apply');
      const testUrl = process.env.FOLLOWUPS_F4_TEST_DB_URL;
      if (testUrl) {
        assertTestUrl(testUrl);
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
