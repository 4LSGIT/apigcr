#!/usr/bin/env node
// scripts/leadsL1cCaseBrandComment.js
//
/**
 * Leads L1c — the COMMENT on cases.brand_id, brought in line with L1c.
 *
 * The comment said "Set by staff on the case, never derived". Since L1c a case
 * that a booking page CREATES is stamped with its view's brand
 * (routes/booking.js bookingCase), so "set by staff" alone is no longer true.
 * The comment flows into ref/database.sql, which reports and Casey are
 * written from. This changes the comment and nothing else: same type, same
 * NULL default, same position, no row touched. No deploy depends on it and
 * nothing reads a column comment at run time; it may run before or after the
 * L1c backend. `cases` is a report-manifest table, but a comment change
 * touches no grant: no regrant.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/leadsL1cCaseBrandComment.js            # CHECK — read-only
 *   node scripts/leadsL1cCaseBrandComment.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * comment every time. It refuses a column of another shape (type, NULL,
 * default, extra) and a comment that is neither the old text nor the new one
 * — somebody else's edit is not overwritten.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER
 * (a metadata lock queued behind a long transaction stalls every query on
 * `cases`). ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding
 * the table (real-engine twin: tests/leadsL1c.mysql.test.js).
 */
'use strict';

const path = require('path');

const OLD_COMMENT = "brands.id this case belongs to; NULL = the firm. Set by staff on the case, never derived. Read by sends about the case that have no appointment of their own, and offered as the brand of an appointment made on the case. No FK: brands are deactivated, never deleted";
const NEW_COMMENT = "brands.id this case belongs to; NULL = the firm. Set by staff on the case, or STAMPED at creation from the booking view whose booking created the case (booking_views.brand_id, leads L1c); never derived at read time, and a lead a booking joins keeps its own. Read by sends about the case that have no appointment of their own, and offered as the brand of an appointment made on the case. No FK: brands are deactivated, never deleted";
const SET_COMMENT = `MODIFY COLUMN \`brand_id\` int unsigned DEFAULT NULL COMMENT '${NEW_COMMENT.replace(/'/g, "''")}'`;

async function brandId(conn) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND COLUMN_NAME = 'brand_id'`);
  if (!row) throw new Error('cases.brand_id is missing — this only changes its comment');
  if (row.type !== 'int unsigned' || row.nullable !== 'YES' || row.dflt != null || (row.extra || '') !== '') {
    throw new Error(`cases.brand_id has an unexpected shape (${row.type}, nullable ${row.nullable}, default ${row.dflt}, ${row.extra || 'plain'})`);
  }
  return row;
}

/** → true when the comment is the new one, false when it is the old one; throws on any other text. */
function commentState(row) {
  if (row.comment === NEW_COMMENT) return true;
  if (row.comment === OLD_COMMENT) return false;
  throw new Error(`cases.brand_id carries a comment this script does not know — not overwriting it: "${row.comment}"`);
}

async function counts(conn) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS total, COUNT(brand_id) AS branded, COALESCE(SUM(brand_id), 0) AS sum FROM cases');
  return { total: Number(r.total), branded: Number(r.branded), sum: Number(r.sum) };
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const before = await brandId(conn);
  const done = commentState(before);
  const was = await counts(conn);
  log(`cases.brand_id comment: ${done ? 'current' : 'to change'} (${was.total} cases, ${was.branded} branded)`);

  if (!apply) {
    const line = done
      ? 'GO — CHECK passed, nothing left to do.'
      : 'GO — CHECK passed, nothing written. Next: node scripts/leadsL1cCaseBrandComment.js --apply';
    log(`\n${line}`);
    return { ok: true, changed: false, line };
  }
  if (done) {
    const line = 'GO — nothing left to do.';
    log(`\n${line}`);
    return { ok: true, changed: false, line };
  }

  await conn.query(`ALTER TABLE \`cases\` ${SET_COMMENT}, ALGORITHM=INSTANT`);
  log('  ✓ changed the comment on cases.brand_id');

  // End state, read fresh: the comment is the new one and nothing else moved.
  const after = await brandId(conn);
  if (after.comment !== NEW_COMMENT) throw new Error('cases.brand_id does not carry the new comment');
  if (Number(after.pos) !== Number(before.pos)) throw new Error(`cases.brand_id moved from position ${before.pos} to ${after.pos}`);
  const now = await counts(conn);
  if (now.total < was.total) throw new Error(`cases row count fell from ${was.total} to ${now.total}`);
  if (now.branded < was.branded || now.sum < was.sum) throw new Error(`branded cases changed: ${was.branded} (sum ${was.sum}) before, ${now.branded} (sum ${now.sum}) after`);
  const line = `GO — the comment on cases.brand_id is current (${now.total} cases, ${now.branded} branded). Next: tell Claude; nothing waits on this.`;
  log(`\n${line}`);
  return { ok: true, changed: true, line };
}

module.exports = { run, OLD_COMMENT, NEW_COMMENT, SET_COMMENT };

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
