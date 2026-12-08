#!/usr/bin/env node
// scripts/hostsS3cComments.js
//
/**
 * hosts-routes S3c — the column comments of `hosts` that S3c made false.
 *
 * Since S3c the code READS hosts.brand_id: it groups the public hosts (the
 * firm's, and each brand's) and "the primary" is the primary of a host's own
 * group (lib/publicHosts.js). Three comments written by S3a say otherwise
 * (brand_id "NOT READ by any code yet"). This rewrites those three comments
 * and nothing else: same type, nullability, default, position and keys.
 *
 *   node scripts/hostsS3cComments.js            # CHECK — read-only (default)
 *   node scripts/hostsS3cComments.js --apply    # rewrite the comments
 *
 * Order does not matter against the S3c backend: a comment is not read by
 * code. One connection, lock_wait_timeout 5 (a MODIFY that only changes a
 * comment is a metadata change, but it still takes the metadata lock).
 * Resumable: a column whose comment is already the new one is left alone; a
 * comment that is neither the old nor the new one is refused, not rewritten.
 * Ends on ONE GO / NO-GO line.
 *
 * Test override: HOSTS_S3C_TEST_DB_URL (a local *_test database on a port
 * other than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

const TABLE = 'hosts';
// [column, the definition without its comment, the shape information_schema shows, the S3a comment, the new one]
const TARGETS = [
  ['is_primary', "tinyint(1) NOT NULL DEFAULT '0'", 'tinyint(1)|NO|0',
    '1 = the host client-facing links are minted on (lib/firmConfig publicUrl) and the target of every redirect to the canonical host. Exactly one active public row should carry it (app-validated); if several or none do, the first by is_primary DESC, id is used and the reader logs it',
    "1 = the primary of its group: the firm's hosts (brand_id NULL) or one brand's. Links are minted on it (lib/firmConfig publicUrl / publicUrlFor) and its group's redirects go to it. One active public row per group should carry it (app-validated); if several or none do, the first by is_primary DESC, id leads and the reader logs it"],
  ['redirect_to_primary', "tinyint(1) NOT NULL DEFAULT '0'", 'tinyint(1)|NO|0',
    '1 = GET and HEAD on this host answer 302 to the same URL on the primary host (routes/pageLanding.js); POST is answered in place. 0 = the host serves in place. Ignored on the primary itself',
    '1 = GET and HEAD on this host answer 302 to the same URL on the primary host of its group (routes/pageLanding.js); POST is answered in place. 0 = the host serves in place. Ignored on a primary itself'],
  ['brand_id', 'int unsigned DEFAULT NULL', 'int unsigned|YES|NULL',
    'brands.id this host belongs to; NULL = the firm. NOT READ by any code yet. No FK: brands are deactivated, never deleted',
    "brands.id this host belongs to; NULL = the firm. Groups the hosts (lib/publicHosts.js): a brand's links are minted on its own primary. Read by the host row's status only: a retired brand's host keeps resolving. No FK: brands are deactivated, never deleted"],
];
const CMD = 'node scripts/hostsS3cComments.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('HOSTS_S3C_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

/** Everything about the table that must not change, and each target's comment. */
async function state(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  if (!cols.length) throw new Error(`no ${TABLE} table here — this is not the expected database (run hosts-routes S3a first)`);
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [TABLE]);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\``);
  const dflt = (c) => (c.dflt === null ? 'NULL' : c.dflt);
  return {
    // every column's shape and position, comments left out
    shape: cols.map((c) => `${c.name}:${c.type}|${c.nullable}|${dflt(c)}|${c.extra}|${c.pos}|${c.collation}`).join('\n'),
    keys: idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|'),
    rows: Number(n),
    // the comment of every column that is NOT a target must not move either
    otherComments: cols.filter((c) => !TARGETS.some((t) => t[0] === c.name)).map((c) => `${c.name}:${c.comment}`).join('\n'),
    col: new Map(cols.map((c) => [c.name, { short: `${c.type}|${c.nullable}|${dflt(c)}`, comment: String(c.comment || '') }])),
  };
}

/** Which targets still carry the S3a comment. Throws on anything unexpected. */
function pending(st) {
  const todo = [];
  for (const [name, , short, oldComment, newComment] of TARGETS) {
    const c = st.col.get(name);
    if (!c) throw new Error(`${TABLE} has no ${name} column — this is not the expected table`);
    if (c.short !== short) throw new Error(`${TABLE}.${name} is ${c.short}, expected ${short} — not rewriting a column of another shape`);
    if (c.comment === newComment) continue;
    if (c.comment !== oldComment) throw new Error(`${TABLE}.${name} has a comment that is neither S3a's nor S3c's — read it before changing it:\n  ${c.comment}`);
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
    log(`\nGO — the three comments of ${TABLE} already describe S3c; nothing to do.`);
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
    if (now.otherComments !== before.otherComments) throw new Error(`a comment other than the three changed at ${name}`);
    if (now.col.get(name).comment !== newComment) throw new Error(`${TABLE}.${name} comment is not the new one after the ALTER`);
    log(`  ✓ ${name}`);
  }
  const left = pending(await state(conn));
  if (left.length) throw new Error(`still to rewrite after the run: ${left.join(', ')}`);
  log(`\nGO — the comments of ${todo.join(', ')} now describe S3c; nothing else changed.`);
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
      const testUrl = process.env.HOSTS_S3C_TEST_DB_URL;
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
