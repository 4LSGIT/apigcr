#!/usr/bin/env node
// scripts/hostsS5eAdoptedAt.js
//
/**
 * hosts-routes S5e — the mark of an ADOPTED host: a new column
 * `hosts`.`cf_adopted_at` datetime NULL (UTC).
 *
 * scripts/frontDoor.js `hostname add --adopt` attaches a host the app serves
 * ALREADY (an active public row) to the platform as a client hostname, and
 * sets this column in the same statement that writes Cloudflare's id. While
 * it is set, the script never switches the row off — `hostname remove`
 * refuses it, whatever else can or cannot be read — and `hostname release`
 * is the way back: it clears both. Without the mark an adopted host is
 * indistinguishable from a client hostname that was born pending and turned
 * on, which `hostname remove` DOES switch off.
 *
 *   node scripts/hostsS5eAdoptedAt.js            # CHECK — read-only (default)
 *   node scripts/hostsS5eAdoptedAt.js --apply    # add the column
 *
 * Added last, ALGORITHM=INSTANT (no table rebuild; the statement fails rather
 * than fall back to one). Needs hosts-routes S5b's column first
 * (scripts/hostsS5bCustomHostname.js): refused without it.
 *
 * Order against the backend does not matter: no code of the app reads the
 * column (lib/publicHosts.js selects named columns), and the rollout
 * script's `hostname` stages end NO-GO naming this script until it has run.
 * One connection, lock_wait_timeout 5. Resumable: a column that is already
 * there, as this script writes it, is left alone; a column of that name with
 * another shape, place or comment is refused, not rewritten. Ends on ONE
 * GO / NO-GO line.
 *
 * Test override: HOSTS_S5E_TEST_DB_URL (a local *_test database on a port
 * other than 3306 — 3306 is production on a dev machine).
 * Statement kept at ref/migrations/2026-12-16_hosts_s5e_adopted_at.sql.
 * Tests: tests/hostsS5eAdoptedAt.mysql.test.js.
 */
'use strict';

const path = require('path');

const TABLE = 'hosts';
const NEEDS = 'cf_custom_hostname_id';
const COLUMN = {
  name: 'cf_adopted_at',
  ddl: 'datetime DEFAULT NULL',
  short: 'datetime|YES|NULL',
  comment: "UTC. Set when a host the app already served (an active row) was attached as a client hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it",
};
const CMD = 'node scripts/hostsS5eAdoptedAt.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('HOSTS_S5E_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

const LATER_COMMENT = "UTC. Set when an ACTIVE row — a public host the app already served, or a portal row — was attached as a custom hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it";

/** Every column (shape, position, collation, comment), every key, the row count. */
async function state(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            ORDINAL_POSITION AS pos, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  if (!cols.length) throw new Error(`no ${TABLE} table here — this is not the expected database (run hosts-routes S3a first)`);
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [TABLE]);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\``);
  const dflt = (c) => (c.dflt === null ? 'NULL' : c.dflt);
  const line = (c) => `${c.name}:${c.type}|${c.nullable}|${dflt(c)}|${c.extra}|${c.pos}|${c.collation}`;
  return {
    cols,
    // every column's shape and position, comments left out — and the same without the new column
    shape: cols.map(line).join('\n'),
    shapeOfOld: cols.filter((c) => c.name !== COLUMN.name).map(line).join('\n'),
    keys: idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|'),
    rows: Number(n),
    comments: (skip) => cols.filter((c) => !skip.includes(c.name)).map((c) => `${c.name}:${c.comment}`).join('\n'),
    col: new Map(cols.map((c) => [c.name, { short: `${c.type}|${c.nullable}|${dflt(c)}`, pos: Number(c.pos), comment: String(c.comment || '') }])),
  };
}

/** Is the column still to add? Throws on anything unexpected. */
function pending(st) {
  if (!st.col.get(NEEDS)) throw new Error(`${TABLE} has no ${NEEDS} column — hosts-routes S5b has not run here: node scripts/hostsS5bCustomHostname.js --apply first`);
  const c = st.col.get(COLUMN.name);
  if (!c) return true;
  if (c.short !== COLUMN.short) throw new Error(`${TABLE}.${COLUMN.name} exists as ${c.short}, expected ${COLUMN.short} — a column of that name this script did not add; not touching it`);
  if (c.pos !== st.cols.length) throw new Error(`${TABLE}.${COLUMN.name} exists but is not the last column — a column of that name this script did not add; not touching it`);
  // the comment this script writes, or the one scripts/hostsS12AdoptedAtComment.js rewrote it to (same column, same shape)
  if (c.comment !== COLUMN.comment && c.comment !== LATER_COMMENT) throw new Error(`${TABLE}.${COLUMN.name} exists with another comment than this script writes — read it before changing it:\n  ${c.comment}`);
  return false;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  log(`${TABLE}: ${before.rows} row(s); to do — ${todo ? `add the column ${COLUMN.name}` : 'nothing'}`);

  if (!todo) {
    log(`\nGO — ${TABLE} has ${COLUMN.name}; nothing to do.`);
    return { ok: true, changed: false };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply will add the column ${COLUMN.name} (no other change). Next: ${CMD} --apply`);
    return { ok: true, changed: false };
  }

  await conn.query(`ALTER TABLE \`${TABLE}\` ADD COLUMN \`${COLUMN.name}\` ${COLUMN.ddl} COMMENT ?, ALGORITHM=INSTANT`, [COLUMN.comment]);
  const now = await state(conn);
  // every column that was there is as it was — shape, position, collation, comment — and exactly one was added, last
  if (now.shapeOfOld !== before.shape) throw new Error(`${TABLE} changed shape at ${COLUMN.name}:\nwas\n${before.shape}\nnow\n${now.shapeOfOld}`);
  if (now.cols.length !== before.cols.length + 1) throw new Error(`${TABLE} had ${before.cols.length} column(s), now ${now.cols.length} — expected exactly one more`);
  if (now.keys !== before.keys) throw new Error(`the keys of ${TABLE} changed at ${COLUMN.name}: were ${before.keys}, now ${now.keys}`);
  if (now.rows !== before.rows) throw new Error(`${TABLE} had ${before.rows} row(s), now ${now.rows}`);
  if (now.comments([COLUMN.name]) !== before.comments([COLUMN.name])) throw new Error(`a comment of another column changed at ${COLUMN.name}`);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\` WHERE \`${COLUMN.name}\` IS NOT NULL`);
  if (Number(n) !== 0) throw new Error(`${n} row(s) of ${TABLE} carry a ${COLUMN.name} straight after the column was added`);
  if (pending(now)) throw new Error(`${TABLE}.${COLUMN.name} is not there after the ALTER`);
  log(`  ✓ ${COLUMN.name} (every row NULL)`);
  log(`\nGO — done: add the column ${COLUMN.name}; nothing else changed. Next: node scripts/frontDoor.js platform`);
  return { ok: true, changed: true };
}

module.exports = { run, COLUMN, TABLE, NEEDS, assertTestUrl, pending, state };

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
      const testUrl = process.env.HOSTS_S5E_TEST_DB_URL;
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
