#!/usr/bin/env node
// scripts/courtDocsS2Tables.js
//
/**
 * court-docs S2 — create `court_docket_entries` and `court_doc_files`.
 * Record and DDL: ref/migrations/2026-12-24_court_docs_tables.sql.
 *
 *   node scripts/courtDocsS2Tables.js            # CHECK (read-only)
 *   node scripts/courtDocsS2Tables.js --apply    # create + verify
 *
 * ONE connection; sets lock_wait_timeout = 5 before the DDL. Purely additive:
 * two CREATE TABLE IF NOT EXISTS (read from the record file, so the two cannot
 * drift), then a VERIFY that each table has every column and key the record
 * declares. Re-runnable at any point. Ends on ONE GO / NO-GO line.
 *
 * Runs BEFORE the S2 backend deploys (SQL → backend); nothing reads or writes
 * either table until then.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const RECORD = path.join(__dirname, '..', 'ref', 'migrations', '2026-12-24_court_docs_tables.sql');
const TABLES = Object.freeze(['court_docket_entries', 'court_doc_files']);

/** The CREATE TABLE statements, read from the record file (comment lines stripped). */
function createTableSql() {
  const body = fs.readFileSync(RECORD, 'utf8').split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
  const stmts = body.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean);
  const out = {};
  for (const t of TABLES) {
    const s = stmts.find((x) => x.startsWith(`CREATE TABLE IF NOT EXISTS ${t} (`));
    if (!s) throw new Error(`the record file has no CREATE TABLE statement for ${t}`);
    out[t] = s;
  }
  if (stmts.length !== TABLES.length) throw new Error(`the record file holds ${stmts.length} statements, expected ${TABLES.length}`);
  return out;
}

/** What the record declares: per table, its column names and key names. */
function declared() {
  const sql = createTableSql();
  const out = {};
  for (const t of TABLES) {
    const lines = sql[t].split('\n').slice(1);
    const columns = [];
    const keys = [];
    for (const l of lines) {
      const k = /^\s*(?:UNIQUE KEY|KEY)\s+(\w+)\s*\(/.exec(l);
      if (k) { keys.push(k[1]); continue; }
      if (/^\s*PRIMARY KEY/.test(l)) { keys.push('PRIMARY'); continue; }
      const c = /^\s{2}([a-z_]+)\s+[A-Z]/.exec(l);
      if (c) columns.push(c[1]);
    }
    out[t] = { columns, keys };
  }
  return out;
}

async function state(conn) {
  const [cols] = await conn.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`, [TABLES]);
  const [keys] = await conn.query(
    `SELECT DISTINCT TABLE_NAME AS t, INDEX_NAME AS k FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`, [TABLES]);
  const out = {};
  for (const t of TABLES) {
    out[t] = {
      columns: cols.filter((r) => r.t === t).map((r) => r.c),
      keys: keys.filter((r) => r.t === t).map((r) => r.k),
    };
  }
  return out;
}

/** What each table still lacks against the record; an absent table lacks everything. */
function missing(want, have) {
  const out = [];
  for (const t of TABLES) {
    for (const c of want[t].columns) if (!have[t].columns.includes(c)) out.push(`${t}.${c}`);
    for (const k of want[t].keys) if (!have[t].keys.includes(k)) out.push(`${t} key ${k}`);
  }
  return out;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  const want = declared();
  const sql = createTableSql();
  let have = await state(conn);
  const exists = (t) => have[t].columns.length > 0;
  log(TABLES.map((t) => `${t}: ${exists(t) ? `EXISTS (${have[t].columns.length} columns)` : 'does not exist'}`).join('; '));

  let lacks = missing(want, have);
  if (!lacks.length) {
    const line = 'ALREADY APPLIED — GO. Both tables exist with every declared column and key. Next: land court-docs S2.';
    log(line); return { ok: true, created: [], line };
  }
  // a table that exists but lacks a declared column is not something CREATE IF NOT EXISTS can mend
  const partial = TABLES.filter((t) => exists(t) && lacks.some((m) => m.startsWith(`${t}.`) || m.startsWith(`${t} key`)));
  if (partial.length) {
    const line = `NO-GO — ${partial.join(', ')} exist(s) but differ(s) from the record: ${lacks.join(', ')}. Nothing was changed. Paste this to Claude.`;
    log(line); return { ok: false, created: [], line };
  }
  if (!apply) {
    const line = `CHECK OK — GO. Will create: ${TABLES.filter((t) => !exists(t)).join(', ')}. Next: node scripts/courtDocsS2Tables.js --apply`;
    log(line); return { ok: true, created: [], line };
  }

  await conn.query('SET SESSION lock_wait_timeout = 5');
  const created = [];
  for (const t of TABLES) {
    if (exists(t)) continue;
    await conn.query(sql[t]);
    created.push(t);
    log(`  ✓ CREATE TABLE ${t}`);
  }
  have = await state(conn);
  lacks = missing(want, have);
  if (lacks.length) {
    const line = `NO-GO — after the create, still missing: ${lacks.join(', ')}. The tables stay (nothing reads them). Paste this to Claude.`;
    log(line); return { ok: false, created, line };
  }
  const line = `APPLIED — GO. Created ${created.join(', ')}; every declared column and key verified. Next: land court-docs S2.`;
  log(line); return { ok: true, created, line };
}

module.exports = { run, createTableSql, declared, missing, RECORD, TABLES };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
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
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
