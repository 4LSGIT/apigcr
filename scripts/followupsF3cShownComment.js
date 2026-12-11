#!/usr/bin/env node
// scripts/followupsF3cShownComment.js
//
/**
 * Follow-ups F3c — the column comment F3c (a short Still open) made incomplete
 * (ref/FOLLOWUPS_DESIGN.md §13 "F3c").
 *
 *   followup_digests.shown   gains `open_folded` {count, ids} — the Still-open items
 *                            folded into one counted line (no buttons; a digest
 *                            button never acts on them).
 *
 * Comments only: same type, collation, nullability, default, position and keys.
 *
 *   node scripts/followupsF3cShownComment.js            # CHECK — read-only (default)
 *   node scripts/followupsF3cShownComment.js --apply    # rewrite the comment
 *
 * ORDER: after scripts/followupsF3bComments.js --apply — the old text here is F3b's
 * new one (frozen); before it, CHECK refuses and writes nothing. Against the F3c
 * backend the order does not matter: a comment is not read by code. One connection,
 * lock_wait_timeout 5. Resumable: a comment that is already the new one is left alone;
 * one that is neither the old nor the new is refused, not rewritten. Ends on ONE
 * GO / NO-GO line.
 *
 * Test override: FOLLOWUPS_F3C_TEST_DB_URL (a local *_test database on a port other
 * than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

// [table, column, the definition without its comment, the shape information_schema shows, the old comment, the new one]
const TARGETS = [
  ['followup_digests', 'shown', 'json DEFAULT NULL', 'json|YES|NULL',
    'what the digest showed: followup_items ids per group {due_soon, new, open, unknown_no_message: {count, ids}}, and buttons {"<item id>": cta_links.id} when buttons were minted (F3b: the one link a digest button acts through). Written on the claimed row before the send. Ids only — no text, no address',
    'what the digest showed: followup_items ids per group {due_soon, new, open, open_folded: {count, ids}, unknown_no_message: {count, ids}} (open_folded, F3c: the Still-open items folded into one counted line — no buttons, and not a list a digest button acts on), and buttons {"<item id>": cta_links.id} when buttons were minted (F3b: the one link a digest button acts through). Written on the claimed row before the send. Ids only — no text, no address'],
];
const TABLES = [...new Set(TARGETS.map((t) => t[0]))];
const CMD = 'node scripts/followupsF3cShownComment.js';
const label = (t) => `${t[0]}.${t[1]}`;

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('FOLLOWUPS_F3C_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

/** Everything about one table that must not change, and each column's comment. */
async function tableState(conn, table) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table]);
  if (!cols.length) throw new Error(`no ${table} table here — this is not the expected database`);
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [table]);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
  const dflt = (c) => (c.dflt === null ? 'NULL' : c.dflt);
  return {
    shape: cols.map((c) => `${c.name}:${c.type}|${c.nullable}|${dflt(c)}|${c.extra}|${c.pos}|${c.collation}`).join('\n'),
    keys: idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|'),
    rows: Number(n),
    otherComments: cols.filter((c) => !TARGETS.some((t) => t[0] === table && t[1] === c.name)).map((c) => `${c.name}:${c.comment}`).join('\n'),
    col: new Map(cols.map((c) => [c.name, { short: `${c.type}|${c.nullable}|${dflt(c)}`, collation: c.collation || null, comment: String(c.comment || '') }])),
  };
}

async function state(conn) {
  const out = {};
  for (const t of TABLES) out[t] = await tableState(conn, t);
  return out;
}

/** Which targets still carry the old comment. Throws on anything unexpected — before any write. */
function pending(st) {
  const todo = [];
  for (const t of TARGETS) {
    const [table, name, ddl, short, oldComment, newComment] = t;
    const c = st[table].col.get(name);
    if (!c) throw new Error(`${table} has no ${name} column — this is not the expected table`);
    if (c.short !== short) throw new Error(`${label(t)} is ${c.short}, expected ${short} — not rewriting a column of another shape`);
    // the MODIFY restates the ddl's collation, so a column of another one would be converted, not re-commented
    const collation = (ddl.match(/\bCOLLATE (\w+)/) || [])[1] || null;
    if (c.collation !== collation) throw new Error(`${label(t)} has collation ${c.collation}, expected ${collation} — not rewriting a column of another collation`);
    if (c.comment === newComment) continue;
    if (c.comment !== oldComment) {
      throw new Error(`${label(t)} has a comment that is neither the old one nor F3c's (run scripts/followupsF3bComments.js --apply first: the old text here is F3b's) — read it before changing it:\n  ${c.comment}`);
    }
    todo.push(t);
  }
  return todo;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  log(`${TABLES.map((t) => `${t}: ${before[t].rows} row(s)`).join('; ')}; comments to rewrite — ${todo.map(label).join(', ') || 'none'}`);
  if (!todo.length) {
    log('\nGO — the comment already describes F3c; nothing to do.');
    return { ok: true, changed: [] };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply rewrites the comment of ${todo.map(label).join(', ')} (no other change). Next: ${CMD} --apply`);
    return { ok: true, changed: [] };
  }
  for (const t of todo) {
    const [table, name, ddl, , , newComment] = t;
    await conn.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newComment]);
    const now = await tableState(conn, table);
    const was = before[table];
    if (now.shape !== was.shape) throw new Error(`${table} changed shape at ${name}:\nwas\n${was.shape}\nnow\n${now.shape}`);
    if (now.keys !== was.keys) throw new Error(`the keys of ${table} changed at ${name}: were ${was.keys}, now ${now.keys}`);
    if (now.rows !== was.rows) throw new Error(`${table} had ${was.rows} row(s), now ${now.rows}`);
    if (now.otherComments !== was.otherComments) throw new Error(`a comment of ${table} other than ${name}'s changed`);
    if (now.col.get(name).comment !== newComment) throw new Error(`${label(t)} comment is not the new one after the ALTER`);
    log(`  ✓ ${label(t)}`);
  }
  const left = pending(await state(conn));
  if (left.length) throw new Error(`still to rewrite after the run: ${left.map(label).join(', ')}`);
  log(`\nGO — the comment of ${todo.map(label).join(', ')} now describes F3c; nothing else changed.`);
  return { ok: true, changed: todo.map(label) };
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
      const testUrl = process.env.FOLLOWUPS_F3C_TEST_DB_URL;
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
