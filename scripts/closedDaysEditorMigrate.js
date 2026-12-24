#!/usr/bin/env node
// scripts/closedDaysEditorMigrate.js
//
/**
 * What the closed-days editor needs in the database BEFORE its code lands
 * (Availability Manager → The firm; services/closedDaysService.js). The
 * applied SQL is recorded in ref/migrations/2026-12-24_closed_days_editor.sql.
 *
 *   1. firm_blocks.source gains 'rule', the closures made from the firm's own
 *      list. Without it the first save writes '' (relaxed sql_mode).
 *   2. app_settings `firm_calendar_data`: two years of holiday dates and sunset
 *      times, looked up now. MUST be there first: until it is, a closed day
 *      that follows the sun runs on its fixed hours (18:00), which in winter is
 *      after sunset.
 *   3. app_settings `firm_calendars` and `firm_hours`, where absent: the
 *      calendars the list already uses, and 9:00–18:00 on every day but a
 *      weekday the list closes.
 *   4. DROP TABLE holidays: empty, and nothing reads it.
 *   5. the COMMENT of app_settings_versions names this second writer.
 *
 * The code live today ignores 1–3, so any time may pass before the landing.
 *
 * ROLLING THE CODE BACK after a save or the monthly job: the old code knows a
 * holiday only from closures of source 'yom_tov', which are 'rule' by then, and
 * takes the day as OPEN. Run its generate_firm_blocks at once: it writes them
 * again. For the same reason save nothing until the old revision has drained.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/closedDaysEditorMigrate.js            # CHECK — read-only
 *   node scripts/closedDaysEditorMigrate.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply reads the live state every time and
 * does only what is left. ONE connection, because lock_wait_timeout must reach
 * the ALTER and the DROP: a metadata lock queued behind a long transaction
 * stalls every query on the table, and booking pages read firm_blocks.
 */
'use strict';

const path = require('path');
const { DateTime } = require('luxon');

const OLD_TYPE = "enum('shabbos','yom_tov','manual')";
const NEW_TYPE = "enum('shabbos','yom_tov','manual','rule')";
const COMMENT = 'rule = made from the firm\'s closed-days list (services/closedDaysService.js), replaced whenever the list is saved; shabbos / yom_tov = the generator before it; manual = typed in, never touched by code';
const DDL = `ALTER TABLE firm_blocks
  MODIFY COLUMN source ${NEW_TYPE} CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'manual' COMMENT '${COMMENT.replace(/'/g, "''")}',
  ALGORITHM=INSTANT`;
const HISTORY_COMMENT = 'Change history of app_settings values: one row per value change made through routes/api.appSettings.js (PUT, POST create, restore) or services/closedDaysService.js save (Availability Manager), written in the same transaction as the change; none when a save left the value unchanged. Never holds a secret: those routes never write one. Writes made elsewhere (automation set_setting / update_db, runtime state, key rotation, the SU db console) are not recorded.';
const PUT = 'INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, ?)';

async function run(conn, { apply, log = console.log }) {
  const closedDays = require('../lib/closedDays');
  const { gather, zipOf, usedBy } = require('../services/closedDaysService');
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const sourceNow = async () => {
    const [[c]] = await conn.query(
      "SELECT COLUMN_TYPE AS type, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'firm_blocks' AND COLUMN_NAME = 'source'");
    return c || null;
  };
  const settings = async () => {
    const [rows] = await conn.query("SELECT `key`, `value` FROM app_settings WHERE `key` IN ('firm_closed_days','firm_address','firm_calendars','firm_hours','firm_calendar_data')");
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };
  const holidaysTable = async () => {
    const [t] = await conn.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'holidays'");
    return t.length > 0;
  };

  // 1. the column
  const col = await sourceNow();
  if (!col) throw new Error('firm_blocks.source is not there');
  if (col.type !== OLD_TYPE && col.type !== NEW_TYPE) throw new Error(`firm_blocks.source is ${col.type}, which this script does not know`);
  const doCol = col.type === OLD_TYPE;
  const [[{ blocks }]] = await conn.query('SELECT COUNT(*) AS blocks FROM firm_blocks');
  log(`firm_blocks.source: ${doCol ? "'rule' to add" : "'rule' already there"} (${blocks} rows)`);

  // 2–3. the settings
  const now = await settings();
  const rules = closedDays.parse(now.firm_closed_days || '');
  const zip = zipOf(JSON.parse(now.firm_address || 'null'));
  const data = await gather({ rules, calendars: usedBy(rules), have: null, fresh: true, zip });
  const holidays = Object.values(data.holidays).flat().length;
  log(`looked up: ${data.sunsets ? data.sunsets.length : 0} sunsets for ${data.zip}, ${holidays} holidays, ${data.from} to ${data.to}`);
  const shut = new Set(rules.filter((r) => r.effect === 'closed' && r.when.type === 'weekly').map((r) => r.when.weekday));
  const add = {};
  if (now.firm_calendars == null) add.firm_calendars = JSON.stringify(usedBy(rules));
  if (now.firm_hours == null) add.firm_hours = JSON.stringify(Array.from({ length: 7 }, (_, d) => (shut.has(d) ? null : ['09:00', '18:00'])));
  if (now.firm_calendar_data == null) add.firm_calendar_data = JSON.stringify(data);
  log(`settings to add: ${Object.keys(add).join(', ') || 'none'}`);

  // 4. the unread table
  const doDrop = await holidaysTable();
  if (doDrop) {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM holidays');
    if (Number(n)) throw new Error(`holidays holds ${n} rows; it was empty when this was written`);
    const [refs] = await conn.query(
      `SELECT 'trigger' AS kind, TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND ACTION_STATEMENT REGEXP '\\\\bholidays\\\\b'
       UNION ALL SELECT 'view', TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() AND VIEW_DEFINITION REGEXP '\\\\bholidays\\\\b'
       UNION ALL SELECT 'routine', ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_DEFINITION REGEXP '\\\\bholidays\\\\b'
       UNION ALL SELECT 'foreign key', CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = 'holidays'`);
    if (refs.length) throw new Error(`holidays is named by ${refs.map((r) => `${r.kind} ${r.name}`).join(', ')}`);
  }
  log(`table holidays: ${doDrop ? 'empty and unnamed, to drop' : 'already gone'}`);

  // 5. the history table's comment
  const historyNow = async () => {
    const [[t]] = await conn.query("SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_settings_versions'");
    return t ? t.c : null;
  };
  const doHistory = (await historyNow()) !== HISTORY_COMMENT;
  log(`app_settings_versions comment: ${doHistory ? 'to update' : 'up to date'}`);

  if (!doCol && !Object.keys(add).length && !doDrop && !doHistory) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  if (!apply) {
    log('\nGO — CHECK passed, nothing written. Next: node scripts/closedDaysEditorMigrate.js --apply');
    return { ok: true };
  }

  if (doCol) { await conn.query(DDL); log("  ✓ firm_blocks.source takes 'rule'"); }
  for (const [k, v] of Object.entries(add)) { await conn.query(PUT, [k, v, k === 'firm_calendar_data' ? 0 : 1]); log(`  ✓ ${k}`); }
  if (doDrop) { await conn.query('DROP TABLE holidays'); log('  ✓ dropped holidays'); }

  if (doHistory) { await conn.query('ALTER TABLE app_settings_versions COMMENT = ?', [HISTORY_COMMENT]); log('  ✓ app_settings_versions comment'); }

  // End state, read fresh.
  const c = await sourceNow();
  if (c.type !== NEW_TYPE || c.comment !== COMMENT) throw new Error('firm_blocks.source did not take the change');
  const [[{ after }]] = await conn.query('SELECT COUNT(*) AS after FROM firm_blocks WHERE source IN (\'shabbos\', \'yom_tov\', \'manual\', \'rule\')');
  if (Number(after) !== Number(blocks)) throw new Error(`firm_blocks went from ${blocks} to ${after} rows`);
  const s = await settings();
  for (const [k, v] of Object.entries(add)) if (s[k] !== v) throw new Error(`${k} did not read back as written`);
  const kept = JSON.parse(s.firm_calendar_data);
  const days = DateTime.fromISO(kept.to).diff(DateTime.now(), 'days').days;
  if (rules.some(closedDays.followsSun) && !(days > 600 && Array.isArray(kept.sunsets))) throw new Error('the stored sunset times do not reach far enough');
  if (await holidaysTable()) throw new Error('holidays is still there');
  if ((await historyNow()) !== HISTORY_COMMENT) throw new Error('the app_settings_versions comment did not take');
  log('\nGO — ready for the closed-days editor. Next: land it.');
  return { ok: true };
}

module.exports = { run, DDL, OLD_TYPE, NEW_TYPE, COMMENT, HISTORY_COMMENT };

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
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
