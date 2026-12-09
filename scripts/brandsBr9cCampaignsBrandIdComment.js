#!/usr/bin/env node
// scripts/brandsBr9cCampaignsBrandIdComment.js
//
/**
 * Brands BR9c — the COMMENT on campaigns.brand_id, brought in line with BR9.
 *
 * The column was added by scripts/brandsBr7CampaignsBrandId.js with a comment
 * saying "OPERATIONAL campaigns only". Since BR9 a marketing campaign takes a
 * brand too, and the comment flows into ref/database.sql, which reports and
 * Casey are written from. This changes the comment and nothing else: same
 * type, same NULL default, same position, no row touched. No deploy depends
 * on it and nothing reads a column comment at run time. `campaigns` is a
 * report-manifest table, but a comment change touches no grant: no regrant.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr9cCampaignsBrandIdComment.js            # CHECK — read-only
 *   node scripts/brandsBr9cCampaignsBrandIdComment.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * comment every time. It refuses a comment that is neither the BR7 text nor
 * the new one — somebody else's edit is not overwritten.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER
 * (a metadata lock queued behind a long transaction stalls every query on the
 * table; a campaign mid-send reads its row for every recipient).
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (real-engine twin: tests/brandsBr9c.mysql.test.js).
 */
'use strict';

const path = require('path');

const OLD_COMMENT = "brands.id this campaign speaks for; NULL = the firm. Chosen at compose, OPERATIONAL campaigns only (campaignService.createCampaign refuses it on a marketing one: that send is the law firm's own). Read at send as the brand behind {{firm.*}}, {{brand.*}} and {{staff.*}}. No FK: brands are deactivated, never deleted";
const NEW_COMMENT = "brands.id this campaign speaks for; NULL = the firm. Chosen at compose, on either class. Operational: read at send as the brand behind {{firm.*}}, {{brand.*}} and {{staff.*}}. Marketing: the brand's name, phone, postal address and footer lines (brands.marketing_footer) are frozen into send_snapshot when the send starts. No FK: brands are deactivated, never deleted";
const SET_COMMENT = `MODIFY COLUMN \`brand_id\` int unsigned DEFAULT NULL COMMENT '${NEW_COMMENT.replace(/'/g, "''")}'`;

async function brandId(conn) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'campaigns' AND COLUMN_NAME = 'brand_id'`);
  if (!row) throw new Error('campaigns.brand_id is missing — scripts/brandsBr7CampaignsBrandId.js adds it; this only changes its comment');
  if (row.type !== 'int unsigned' || row.nullable !== 'YES' || row.dflt != null || (row.extra || '') !== '') {
    throw new Error(`campaigns.brand_id has an unexpected shape (${row.type}, nullable ${row.nullable}, default ${row.dflt}, ${row.extra || 'plain'})`);
  }
  return row;
}

/** → true when the comment is the new one, false when it is BR7's; throws on any other text. */
function commentState(row) {
  if (row.comment === NEW_COMMENT) return true;
  if (row.comment === OLD_COMMENT) return false;
  throw new Error(`campaigns.brand_id carries a comment this script does not know — not overwriting it: "${row.comment}"`);
}

async function counts(conn) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS total, COUNT(brand_id) AS branded, COALESCE(SUM(brand_id), 0) AS sum FROM campaigns');
  return { total: Number(r.total), branded: Number(r.branded), sum: Number(r.sum) };
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const before = await brandId(conn);
  const done = commentState(before);
  const was = await counts(conn);
  log(`campaigns.brand_id comment: ${done ? 'current' : 'to change'} (${was.total} campaigns, ${was.branded} branded)`);

  if (!apply) {
    log(done
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr9cCampaignsBrandIdComment.js --apply');
    return { ok: true };
  }
  if (done) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`campaigns\` ${SET_COMMENT}, ALGORITHM=INSTANT`);
  log('  ✓ changed the comment on campaigns.brand_id');

  // End state, read fresh.
  const after = await brandId(conn);
  if (after.comment !== NEW_COMMENT) throw new Error('campaigns.brand_id does not carry the new comment');
  if (Number(after.pos) !== Number(before.pos)) throw new Error(`campaigns.brand_id moved from position ${before.pos} to ${after.pos}`);
  const now = await counts(conn);
  if (now.total < was.total) throw new Error(`campaigns row count fell from ${was.total} to ${now.total}`);
  if (now.branded < was.branded || now.sum < was.sum) throw new Error(`branded campaigns changed: ${was.branded} (sum ${was.sum}) before, ${now.branded} (sum ${now.sum}) after`);
  log(`\nGO — the comment on campaigns.brand_id is current (${now.total} campaigns, ${now.branded} branded). Next: tell Claude; nothing waits on this.`);
  return { ok: true };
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
