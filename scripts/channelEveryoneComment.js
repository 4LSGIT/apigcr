#!/usr/bin/env node
// scripts/channelEveryoneComment.js
//
/**
 * Migadu-native E1a — the column comment of `channel_grants.user`, which said
 * the column holds a users.user id and nothing else. Since E1a it can also hold
 * -1, the grantee "Everyone (all staff)" (services/mailboxService.js EVERYONE;
 * ref/MAILBOX_SYSTEM_DESIGN.md §4.2). This rewrites that one comment: same type,
 * nullability, default, position and keys; no row is added or changed.
 *
 *   node scripts/channelEveryoneComment.js            # CHECK — read-only (default)
 *   node scripts/channelEveryoneComment.js --apply    # rewrite the comment
 *
 * The old text is the one ref/migrations/2026-10-08_mailbox_s0.sql wrote, frozen
 * here. Order does not matter against the backend: a comment is not read by
 * code. One connection, lock_wait_timeout 5 (a comment-only MODIFY still takes
 * the metadata lock). A rerun has nothing to do; a comment that is neither the
 * old nor the new one is refused, not rewritten (another slice changed it: read
 * it first). Ends on ONE GO / NO-GO line.
 *
 * Test override: CHANNEL_EVERYONE_TEST_DB_URL (a local *_test database on a port
 * other than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

const TABLE = 'channel_grants';
// [column, the definition without its comment, the shape information_schema shows, the old comment, the new one]
const TARGETS = [
  ['user', 'tinyint NOT NULL', 'tinyint|NO|NULL',
    'users.user (FK by convention); never 0 - automation bypasses grants (D6)',
    'users.user (FK by convention), or -1 = the grantee Everyone (all staff): at most one such row per channel, can_read / can_send only, never can_manage (app-validated; services/mailboxService.js EVERYONE). Never 0 - automation bypasses grants (D6)'],
];
const CMD = 'node scripts/channelEveryoneComment.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('CHANNEL_EVERYONE_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

/** Everything about the table that must not change, and each target's comment. */
async function state(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  if (!cols.length) throw new Error(`no ${TABLE} table here — this is not the expected database`);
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
    col: new Map(cols.map((c) => [c.name, { short: `${c.type}|${c.nullable}|${dflt(c)}`, collation: c.collation || null, comment: String(c.comment || '') }])),
  };
}

/** Which targets still carry the old comment. Throws on anything unexpected. */
function pending(st) {
  const todo = [];
  for (const [name, ddl, short, oldComment, newComment] of TARGETS) {
    const c = st.col.get(name);
    if (!c) throw new Error(`${TABLE} has no ${name} column — this is not the expected table`);
    if (c.short !== short) throw new Error(`${TABLE}.${name} is ${c.short}, expected ${short} — not rewriting a column of another shape`);
    // the MODIFY restates the ddl's collation, so a column of another one would be converted, not re-commented
    const collation = (ddl.match(/\bCOLLATE (\w+)/) || [])[1] || null;
    if (c.collation !== collation) throw new Error(`${TABLE}.${name} has collation ${c.collation}, expected ${collation} — not rewriting a column of another collation`);
    if (c.comment === newComment) continue;
    if (c.comment !== oldComment) throw new Error(`${TABLE}.${name} has a comment that is neither the old nor the new one — read it before changing it:\n  ${c.comment}`);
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
    log(`\nGO — the comment of ${TABLE}.user already says what -1 is; nothing to do.`);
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
  log(`\nGO — the comment of ${TABLE}.${todo.join(', ')} now says what -1 is; nothing else changed.`);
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
      const testUrl = process.env.CHANNEL_EVERYONE_TEST_DB_URL;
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
