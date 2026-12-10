#!/usr/bin/env node
// scripts/hostsS4dPortalRoleComment.js
//
/**
 * hosts-routes S4d — the column comment of `hosts`.`role` that S4d made false.
 *
 * Since S4d the code READS the role 'portal' rows too: lib/publicHosts.js
 * names them (portalHosts() / isPortal()), lib/frontDoor.js calls such a
 * host 'portal' and routes/pageLanding.js serves only the client portal on
 * it. The comment S4a wrote says "public | app" and "A row with any other
 * role is ignored". This rewrites that one comment and nothing else: same
 * type, collation, nullability, default, position and keys.
 *
 *   node scripts/hostsS4dPortalRoleComment.js            # CHECK — read-only (default)
 *   node scripts/hostsS4dPortalRoleComment.js --apply    # rewrite the comment
 *
 * Order does not matter against the S4d backend: a comment is not read by
 * code. One connection, lock_wait_timeout 5 (a MODIFY that only changes a
 * comment is a metadata change, but it still takes the metadata lock).
 * Resumable: a comment that is already the new one is left alone; a comment
 * that is neither the old nor the new one is refused, not rewritten.
 * Ends on ONE GO / NO-GO line.
 *
 * Test override: HOSTS_S4D_TEST_DB_URL (a local *_test database on a port
 * other than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

const TABLE = 'hosts';
// [column, the definition without its comment, the shape information_schema shows, the S4a comment, the new one]
const TARGETS = [
  // The MODIFY restates the whole definition: type, character set and
  // collation (the table's own — stated so a server default can never replace
  // it), NOT NULL and the default.
  ['role', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'", 'varchar(16)|NO|public',
    "public | app (app-validated). public = a host the firm's client-facing surface is served on (the landing origin); app = a host of the staff app. Both are read (lib/publicHosts.js): appHosts() names the app rows and lib/frontDoor.js treats them as hosts of the staff app, never as public hosts. A row with any other role is ignored",
    "public | app | portal (app-validated). public = a host the firm's client-facing surface is served on (the landing origin); app = a host of the staff app; portal = a host of the client portal: it serves only /portal and /api/portal (routes/pageLanding.js), and brand_id says whose portal it is (NULL = the firm's). All three are read (lib/publicHosts.js) and kept apart: a portal host is never a public host or an app host, and no link is minted on it. A row with any other role is ignored"],
];
const CMD = 'node scripts/hostsS4dPortalRoleComment.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('HOSTS_S4D_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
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

/** Which targets still carry the S4a comment. Throws on anything unexpected. */
function pending(st) {
  const todo = [];
  for (const [name, , short, oldComment, newComment] of TARGETS) {
    const c = st.col.get(name);
    if (!c) throw new Error(`${TABLE} has no ${name} column — this is not the expected table`);
    if (c.short !== short) throw new Error(`${TABLE}.${name} is ${c.short}, expected ${short} — not rewriting a column of another shape`);
    if (c.comment === newComment) continue;
    if (c.comment !== oldComment) throw new Error(`${TABLE}.${name} has a comment that is neither S4a's nor S4d's — read it before changing it:\n  ${c.comment}`);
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
    log(`\nGO — the comment of ${TABLE}.role already describes S4d; nothing to do.`);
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
  log(`\nGO — the comment of ${todo.join(', ')} now describes S4d; nothing else changed.`);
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
      const testUrl = process.env.HOSTS_S4D_TEST_DB_URL;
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
