#!/usr/bin/env node
// scripts/clientUploadBatchFilesComment.js
//
/**
 * Storage-seam D5c-2d — the column comment of `client_upload_batches.files`,
 * which lists the four keys an entry holds. On storage that hands out keys an
 * entry also holds the object's key, its storage, the rung, the name the
 * client's file had and the document it was registered as — or the error that
 * kept it unregistered (services/clientUploadKeyService.js,
 * services/clientUploadBatchService.js keyFields). This rewrites that one
 * comment: same type, collation, nullability, default, position and keys; no
 * row is added or changed.
 *
 *   node scripts/clientUploadBatchFilesComment.js                              # CHECK — read-only (default)
 *   node scripts/clientUploadBatchFilesComment.js --apply                      # rewrite the comment
 *   node scripts/clientUploadBatchFilesComment.js --database <schema> [--apply]   # another tenant's schema
 *   node scripts/tenants.js migrate scripts/clientUploadBatchFilesComment.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
 *   With admin_user and admin_password set in the environment the run connects as that account
 *   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
 *
 * The old text is the one the docs intake S3 migration wrote, frozen here.
 * Order does not matter against the backend: a comment is not read by code.
 * One connection, lock_wait_timeout 5 (a comment-only MODIFY still takes the
 * metadata lock). A rerun has nothing to do; a comment that is neither the old
 * nor the new one is refused, not rewritten (another slice changed it: read it
 * first). Ends on ONE GO / NO-GO line.
 *
 * Test override: CLIENT_UPLOAD_FILES_COMMENT_TEST_DB_URL (a local *_test
 * database on a port other than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

const TABLE = 'client_upload_batches';
// [column, the definition without its comment, the shape information_schema shows, the old comment, the new one]
const TARGETS = [
  ['files', 'mediumtext COLLATE utf8mb4_general_ci NOT NULL', 'mediumtext|NO|NULL',
    'JSON array [{name, item_id, item_name, landed_at}], one entry per landed call, capped at 200 (file_count keeps counting). The page\'s close rewrites it as the merged list (landed first, then names only the page reported)',
    'JSON array [{name, item_id, item_name, landed_at}], one entry per landed call, capped at 200 (file_count keeps counting). The page\'s close rewrites it as the merged list (landed first, then names only the page reported). On storage that hands out keys an entry also holds key, source, placement (case|unsorted), orig (the name the client\'s file had; name is then the registered one) and document_id - or, while the file is not registered, error (and gone / transient). services/clientUploadKeyService.js'],
];
const SELF = 'node scripts/clientUploadBatchFilesComment.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('CLIENT_UPLOAD_FILES_COMMENT_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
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

async function run(conn, { apply = false, log = console.log, self = SELF } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  log(`${TABLE}: ${before.rows} row(s); comments to rewrite — ${todo.join(', ') || 'none'}`);
  if (!todo.length) {
    log(`\nGO — the comment of ${TABLE}.files already names the fields of a file registered by its key; nothing to do.`);
    return { ok: true, changed: [] };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply rewrites the comment of ${todo.join(', ')} (no other change). Next: ${self} --apply`);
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
  log(`\nGO — the comment of ${TABLE}.${todo.join(', ')} now names the fields of a file registered by its key; nothing else changed.`);
  return { ok: true, changed: todo };
}

/** argv → { apply, database } or { error }. */
function parseArgs(argv) {
  const out = { apply: false, database: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply' && !out.apply) out.apply = true;
    else if (a === '--database' && out.database === null && /^[A-Za-z0-9_]{1,64}$/.test(argv[i + 1] || '')) out.database = argv[++i];
    else return { error: `Unknown or malformed arguments: ${argv.join(' ')}` };
  }
  return out;
}

module.exports = { run, TARGETS, assertTestUrl, pending, state, parseArgs };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.log(`${args.error}\n\nNO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const testUrl = process.env.CLIENT_UPLOAD_FILES_COMMENT_TEST_DB_URL;
      if (testUrl) {
        assertTestUrl(testUrl);
        if (args.database) throw new Error('--database is not read with the test override: the URL names the database');
        conn = mysql.createConnection({ uri: testUrl, timezone: 'Z' }).promise();
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) {
          if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        }
        // admin_user / admin_password in the environment: another ACCOUNT on the same server (root, for a
        // tenant's schema the .env account holds nothing on). Both or neither; never an argument, never printed.
        const admin = process.env.admin_user ? String(process.env.admin_user) : null;
        if (admin && process.env.admin_password === undefined) throw new Error('admin_user is set without admin_password — set both, or neither');
        if (!admin && process.env.admin_password !== undefined) throw new Error('admin_password is set without admin_user — set both, or neither');
        conn = mysql.createConnection({
          host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
          user: admin || process.env.user, password: admin ? process.env.admin_password : process.env.password,
          database: args.database || process.env.database, timezone: 'Z', connectTimeout: 15_000,
        }).promise();
      }
      const self = args.database ? `${SELF} --database ${args.database}` : SELF;
      const r = await run(conn, { apply: args.apply, self });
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
