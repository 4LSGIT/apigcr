#!/usr/bin/env node
// scripts/bookingSlotsPerDayColumn.js
//
/**
 * booking_views.slots_per_day — "Times shown per day" on a booking page
 * (lib/bookingSlotPick.js). Record:
 * ref/migrations/2027-01-01_booking_views_slots_per_day.sql.
 *
 *   node scripts/tenants.js migrate scripts/bookingSlotsPerDayColumn.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/bookingSlotsPerDayColumn.js --apply
 *
 * MUST RUN BEFORE the code deploys: routes/api.bookingViews.js writes every
 * FIELDS column by name, so the new code on the old table refuses every save
 * of a booking view.
 *
 * One nullable column, no default, no backfill: every existing page goes on
 * showing every open time. ALGORITHM=INSTANT, so the server refuses rather
 * than rebuild the table; ONE connection, lock_wait_timeout 5; a rerun does
 * only what is left. Ends on ONE GO / NO-GO line.
 */
'use strict';

const path = require('path');

const COLUMN = 'slots_per_day';
const COMMENT = 'How many of the open times of a day the public booking page shows, 1-100; NULL = all. Display only, not a cap on bookings: a booked time is replaced by another open one, and the booking accepts any open time (lib/bookingSlotPick.js). App-validated, not DB-enforced';
const DDL = `ALTER TABLE booking_views
  ADD COLUMN ${COLUMN} smallint unsigned NULL DEFAULT NULL COMMENT '${COMMENT}' AFTER granularity_min,
  ALGORITHM=INSTANT`;

async function columnNow(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'booking_views' AND COLUMN_NAME = ?`,
    [COLUMN]);
  return rows[0] || null;
}

function assertShape(got) {
  if (got.type !== 'smallint unsigned' || got.nullable !== 'YES' || got.dflt !== null || got.comment !== COMMENT) {
    throw new Error(`booking_views.${COLUMN} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt})`);
  }
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const [[{ anchor }]] = await conn.query(
    `SELECT COUNT(*) AS anchor FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'booking_views' AND COLUMN_NAME = 'granularity_min'`);
  if (!Number(anchor)) throw new Error('booking_views.granularity_min is missing — this is not the expected table');

  const live = await columnNow(conn);
  if (live) assertShape(live);
  const [[{ total }]] = await conn.query('SELECT COUNT(*) AS total FROM booking_views');
  log(`booking_views: ${total} rows`);
  log(`${COLUMN}: ${live ? 'already there' : 'to add'}`);

  if (live) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  if (!apply) {
    log('\nGO — CHECK passed, nothing written. --apply adds the column and nothing else.');
    return { ok: true };
  }

  await conn.query(DDL);
  log(`  ✓ added ${COLUMN}`);

  // End state, read fresh.
  const after = await columnNow(conn);
  if (!after) throw new Error(`${COLUMN} did not land`);
  assertShape(after);
  const [[end]] = await conn.query(
    `SELECT COUNT(*) AS total, SUM(${COLUMN} IS NOT NULL) AS set_rows FROM booking_views`);
  if (Number(end.total) !== Number(total)) throw new Error(`row count moved from ${total} to ${end.total}`);
  if (Number(end.set_rows)) throw new Error(`${end.set_rows} view(s) already carry a value with no code writing it`);
  log('\nGO — column live, every view NULL (all open times shown).');
  return { ok: true };
}

module.exports = { run, COLUMN, COMMENT, DDL };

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
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined, user: process.env.user, password: process.env.password,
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
