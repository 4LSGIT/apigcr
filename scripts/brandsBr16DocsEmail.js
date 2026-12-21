#!/usr/bin/env node
// scripts/brandsBr16DocsEmail.js
//
/**
 * Brands BR16 — where clients are told to email documents: a nullable
 * docs_email on `brands`, and the firm's own address as a setting
 * (`firm_docs_email`) in place of the literal the sending form's message
 * always carried (ref/BRANDS_DESIGN.md "The client-facing surfaces").
 *
 * RUNS BEFORE the docs-email code lands (SQL → backend → frontend): that code
 * writes the column (every brand save lists it) and reads the setting. Two
 * steps, each done only when missing:
 *
 *   1. brands.docs_email — NULL for every existing brand: its message names
 *      the brand's email, as lib/docsEmail falls back.
 *   2. the app_settings row firm_docs_email = the address the message printed
 *      until now, in the capitals it printed it in — so the firm's message is
 *      the bytes it was. Without the row the setting is blank and the message
 *      would fall back to the firm email. A row that already exists is LEFT,
 *      whatever it holds: it is the firm's own edit.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr16DocsEmail.js            # CHECK — read-only
 *   node scripts/brandsBr16DocsEmail.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds one
 * NULL column and one new row, and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER
 * (an ALTER queued behind a long transaction stalls every query on the table;
 * the global default is a year), and `app_settings` is closed to the session
 * keys. ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the
 * table (real-engine twin: tests/brandsBr16.mysql.test.js). Not in the report
 * manifest: no regrant.
 */
'use strict';

const path = require('path');

const ADD_DOCS_EMAIL = "ADD COLUMN `docs_email` varchar(255) DEFAULT NULL COMMENT 'where this brand''s clients are told to email documents, in the sending form''s document-request message (lib/docsEmail.js). NULL = the brand''s email; both NULL = the message names no address, only the upload link - never the firm''s'";
const SETTING_KEY = 'firm_docs_email';
const SETTING_SEED = 'DOCS@4LSG.COM';   // what routes/api.sending.js printed until BR16, capitals included

async function tableExists(conn, name) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
  return Number(r.n) === 1;
}

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → true when brands.docs_email is there and right, false when absent; throws on a wrong shape. */
async function columnState(conn) {
  const got = await column(conn, 'brands', 'docs_email');
  if (!got) return false;
  if (got.type !== 'varchar(255)' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`brands.docs_email exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

/** → true when the firm_docs_email row exists (whatever it holds). The key column ignores case and trailing spaces. */
async function settingState(conn) {
  const [rows] = await conn.query('SELECT `key` FROM app_settings WHERE `key` = ?', [SETTING_KEY]);
  if (rows.length > 1) throw new Error(`${rows.length} app_settings rows answer to ${SETTING_KEY}`);
  if (rows.length && rows[0].key !== SETTING_KEY) throw new Error(`an app_settings row answers to ${SETTING_KEY} under another spelling (${JSON.stringify(rows[0].key)}) - the registry would not read it`);
  return rows.length === 1;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  if (!(await tableExists(conn, 'brands'))) throw new Error('brands is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)');
  for (const c of ['id', 'name', 'email']) {
    if (!(await column(conn, 'brands', c))) throw new Error(`brands.${c} is missing — this is not the expected table`);
  }
  if (!(await tableExists(conn, 'app_settings'))) throw new Error('app_settings is missing — this is not the expected database');

  const hasColumn = await columnState(conn);
  const hasSetting = await settingState(conn);
  const [[{ brands }]] = await conn.query('SELECT COUNT(*) AS brands FROM brands');
  const [[{ settings }]] = await conn.query('SELECT COUNT(*) AS settings FROM app_settings');
  log(`brands.docs_email: ${hasColumn ? 'present' : 'to add'} (${brands} brands)`);
  log(`app_settings ${SETTING_KEY}: ${hasSetting ? 'present (left as it is)' : `to add, value ${SETTING_SEED}`}`);
  const left = !hasColumn || !hasSetting;

  if (!apply) {
    log(left
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr16DocsEmail.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!left) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  if (!hasColumn) {
    await conn.query(`ALTER TABLE \`brands\` ${ADD_DOCS_EMAIL}, ALGORITHM=INSTANT`);
    log('  ✓ added brands.docs_email');
  }
  if (!hasSetting) {
    // No ON DUPLICATE: a row that appeared since the read is the firm's, and a duplicate-key error says so.
    await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1)', [SETTING_KEY, SETTING_SEED]);
    log(`  ✓ inserted ${SETTING_KEY}`);
  }

  // End state, read fresh.
  if (!(await columnState(conn))) throw new Error('brands.docs_email is still missing');
  if (!(await settingState(conn))) throw new Error(`${SETTING_KEY} is still missing`);
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM brands) AS brands, (SELECT COUNT(*) FROM brands WHERE docs_email IS NOT NULL) AS filled, (SELECT COUNT(*) FROM app_settings) AS settings');
  if (Number(end.brands) < Number(brands)) throw new Error(`brands row count fell from ${brands} to ${end.brands}`);
  if (!hasColumn && Number(end.filled) !== 0) throw new Error(`${end.filled} brand(s) carry a docs_email straight after the column was added`);
  if (Number(end.settings) !== Number(settings) + (hasSetting ? 0 : 1)) throw new Error(`app_settings went from ${settings} rows to ${end.settings}`);
  if (!hasSetting) {
    const [[row]] = await conn.query('SELECT `value`, is_secret FROM app_settings WHERE `key` = ?', [SETTING_KEY]);
    if (row.value !== SETTING_SEED || Number(row.is_secret) !== 0) throw new Error(`${SETTING_KEY} does not hold what was written`);
  }
  log(`\nGO — brands.docs_email and ${SETTING_KEY} are live (${end.brands} brands). Next: tell Claude; the docs-email code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_DOCS_EMAIL, SETTING_KEY, SETTING_SEED };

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
