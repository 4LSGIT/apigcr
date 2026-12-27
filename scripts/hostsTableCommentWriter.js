#!/usr/bin/env node
// scripts/hostsTableCommentWriter.js
//
/**
 * hosts-routes — the TABLE comment of `hosts`, which named the wrong writer.
 *
 * The comment S3a wrote says "Rows are changed in the SU db console". Since
 * S4/S5 the rows are written by scripts/frontDoor.js (host, host --portal,
 * hostname add / status / remove), and since hosts-s8 each of those writes
 * the name's row in the tenant registry in the same transaction — which an
 * edit in the SU db console skips. This rewrites that one comment and
 * nothing else: no column, key, row, column comment, engine or collation.
 *
 *   node scripts/hostsTableCommentWriter.js            # CHECK — read-only (default)
 *   node scripts/hostsTableCommentWriter.js --apply    # rewrite the comment
 *
 * Order does not matter against the backend: a comment is not read by code.
 * One connection, lock_wait_timeout 5 (a comment change is a metadata change,
 * and still takes the metadata lock). Resumable: a comment that is already
 * the new one is left alone; a comment that is neither the old nor the new
 * one is refused, not rewritten. Ends on ONE GO / NO-GO line.
 * Proven on a real engine in tests/hostsTableCommentWriter.mysql.test.js.
 */
'use strict';

const path = require('path');

const TABLE = 'hosts';
const OLD_COMMENT = 'The host names the firm answers on (lib/publicHosts.js is the one reader). Which hosts are public is a security boundary: authored page HTML serves only on a public host, never on the app host that holds the staff login. Rows are changed in the SU db console; the app picks a change up within 60 s.';
const NEW_COMMENT = 'The host names the firm answers on (lib/publicHosts.js is the one reader). Which hosts are public is a security boundary: authored page HTML serves only on a public host, never on the app host that holds the staff login. Rows are written by scripts/frontDoor.js (its host and hostname stages), which writes the name\'s row in the tenant registry in the same transaction; a row changed in the SU db console does not reach the registry (the script\'s check stage shows the difference). The app picks a change up within 60 s.';
const CMD = 'node scripts/hostsTableCommentWriter.js';

/** Everything about the table that must not change, and its comment. */
async function state(conn) {
  const [tables] = await conn.query(
    `SELECT ENGINE AS engine, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [TABLE]);
  if (!tables.length) throw new Error(`no ${TABLE} table here — this is not the expected database`);
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [TABLE]);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\``);
  const dflt = (c) => (c.dflt === null ? 'NULL' : c.dflt);
  return {
    // the table's own properties, every column with its comment, the keys, the row count — the comment left out
    kept: [
      `engine:${tables[0].engine}|collation:${tables[0].collation}`,
      cols.map((c) => `${c.name}:${c.type}|${c.nullable}|${dflt(c)}|${c.extra}|${c.pos}|${c.collation}|${c.comment}`).join('\n'),
      idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|'),
      `rows:${Number(n)}`,
    ].join('\n--\n'),
    rows: Number(n),
    comment: String(tables[0].comment || ''),
  };
}

/** true = still the old comment; false = already the new one. Throws on any other. */
function pending(st) {
  if (st.comment === NEW_COMMENT) return false;
  if (st.comment !== OLD_COMMENT) throw new Error(`${TABLE} has a table comment that is neither the old one nor the new one — read it before changing it:\n  ${st.comment}`);
  return true;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  log(`${TABLE}: ${before.rows} row(s); table comment — ${todo ? 'the old one' : 'already the new one'}`);

  if (!todo) {
    log(`\nGO — the comment of ${TABLE} already names scripts/frontDoor.js as its writer; nothing to do.`);
    return { ok: true, changed: false };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply rewrites the table comment of ${TABLE} (no other change). Next: ${CMD} --apply`);
    return { ok: true, changed: false };
  }

  await conn.query(`ALTER TABLE \`${TABLE}\` COMMENT = ?`, [NEW_COMMENT]);
  const now = await state(conn);
  if (now.kept !== before.kept) throw new Error(`${TABLE} changed beyond its comment:\nwas\n${before.kept}\nnow\n${now.kept}`);
  if (now.comment !== NEW_COMMENT) throw new Error(`the comment of ${TABLE} is not the new one after the ALTER`);
  log('  ✓ table comment');
  log(`\nGO — the comment of ${TABLE} now names scripts/frontDoor.js as its writer; nothing else changed.`);
  return { ok: true, changed: true };
}

module.exports = { run, state, pending, OLD_COMMENT, NEW_COMMENT, TABLE };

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
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      conn = mysql.createConnection({
        host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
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
