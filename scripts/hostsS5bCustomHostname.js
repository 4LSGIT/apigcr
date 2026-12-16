#!/usr/bin/env node
// scripts/hostsS5bCustomHostname.js
//
/**
 * hosts-routes S5b — what `hosts` needs for a client's own hostname
 * (Cloudflare for SaaS custom hostnames, scripts/frontDoor.js `hostname`):
 *
 *   1. a new column `cf_custom_hostname_id` varchar(64) NULL — Cloudflare's id
 *      of the host's custom hostname on the platform zone; NULL = the host is
 *      not attached that way. Added last, ALGORITHM=INSTANT (no table rebuild;
 *      the statement fails rather than fall back to one).
 *   2. the comment of `status`, which gains a third value: `pending` = a row
 *      inserted for a client hostname that Cloudflare has not finished
 *      validating. Nothing in the app reads a pending row
 *      (lib/publicHosts.js loads `status = 'active'` only); the rollout
 *      script turns it active. Same type, collation, nullability, default,
 *      position and keys.
 *
 *   node scripts/hostsS5bCustomHostname.js            # CHECK — read-only (default)
 *   node scripts/hostsS5bCustomHostname.js --apply    # both steps
 *
 * Order against the backend does not matter: no code of the app reads the
 * column or the value, and the rollout script's `hostname` stages end NO-GO
 * naming this script until it has run. One connection, lock_wait_timeout 5.
 * Resumable: a step that is already done is left alone (a run that stopped
 * after step 1 goes on at step 2); a column of that name with another shape,
 * and a `status` comment that is neither the old nor the new one, are
 * refused, not rewritten. Ends on ONE GO / NO-GO line.
 *
 * Test override: HOSTS_S5B_TEST_DB_URL (a local *_test database on a port
 * other than 3306 — 3306 is production on a dev machine).
 * Statements kept at ref/migrations/2026-12-10_hosts_s5b_custom_hostname.sql.
 * Tests: tests/hostsS5bCustomHostname.mysql.test.js.
 */
'use strict';

const path = require('path');

const TABLE = 'hosts';
const COLUMN = {
  name: 'cf_custom_hostname_id',
  ddl: 'varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL',
  short: 'varchar(64)|YES|NULL',
  collation: 'utf8mb4_general_ci',
  comment: "Cloudflare's id of this host's custom hostname on the platform zone (Cloudflare for SaaS: a client's own hostname, attached by scripts/frontDoor.js hostname add). NULL = not attached that way. Written and read by that script only: the app does not read it",
};
// the one column that may stand after COLUMN: the adoption mark of scripts/hostsS5eAdoptedAt.js, added AFTER this script ran
const LATER = ['cf_adopted_at'];
const STATUS = {
  name: 'status',
  // The MODIFY restates the whole definition: type, character set and collation (the table's own), NOT NULL, the default.
  ddl: "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active'",
  short: 'varchar(16)|NO|active',
  charset: 'utf8mb4',
  collation: 'utf8mb4_general_ci',
  old: 'active | off (app-validated). off = kept but not a host of the firm: requests on it are treated as on any unknown host',
  new: "active | pending | off (app-validated). pending = inserted for a client hostname that Cloudflare has not finished validating (scripts/frontDoor.js hostname add); read by nothing but that script, and not a host of the app: lib/publicHosts.js loads active rows only. off = kept but not a host of the firm: requests on it are treated as on any unknown host",
};
const CMD = 'node scripts/hostsS5bCustomHostname.js';

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('HOSTS_S5B_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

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
    line,
    cols,
    // every column's shape and position, comments left out — and the same without the new column
    shape: cols.map(line).join('\n'),
    shapeOfOld: cols.filter((c) => c.name !== COLUMN.name).map(line).join('\n'),
    keys: idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|'),
    rows: Number(n),
    comments: (skip) => cols.filter((c) => !skip.includes(c.name)).map((c) => `${c.name}:${c.comment}`).join('\n'),
    col: new Map(cols.map((c) => [c.name, { short: `${c.type}|${c.nullable}|${dflt(c)}`, charset: c.charset, collation: c.collation, pos: Number(c.pos), comment: String(c.comment || '') }])),
  };
}

/** Which of the two steps are still to do: ['column', 'status']. Throws on anything unexpected. */
function pending(st) {
  const todo = [];
  const c = st.col.get(COLUMN.name);
  if (!c) todo.push('column');
  else {
    if (c.short !== COLUMN.short || c.collation !== COLUMN.collation) throw new Error(`${TABLE}.${COLUMN.name} exists as ${c.short} (${c.collation}), expected ${COLUMN.short} (${COLUMN.collation}) — a column of that name this script did not add; not touching it`);
    // last when this script added it; scripts/hostsS5eAdoptedAt.js then adds cf_adopted_at after it — nothing else may follow
    const later = st.cols.filter((x) => Number(x.pos) > c.pos).map((x) => x.name);
    if (later.some((n) => !LATER.includes(n))) throw new Error(`${TABLE}.${COLUMN.name} exists but is not the last column — a column of that name this script did not add; not touching it`);
    if (c.comment !== COLUMN.comment) throw new Error(`${TABLE}.${COLUMN.name} exists with another comment than this script writes — read it before changing it:\n  ${c.comment}`);
  }
  const s = st.col.get(STATUS.name);
  if (!s) throw new Error(`${TABLE} has no ${STATUS.name} column — this is not the expected table`);
  if (s.short !== STATUS.short) throw new Error(`${TABLE}.${STATUS.name} is ${s.short}, expected ${STATUS.short} — not rewriting a column of another shape`);
  // the MODIFY restates the character set and the collation: on a column that has others it would CHANGE them, not keep them
  if (s.charset !== STATUS.charset || s.collation !== STATUS.collation) throw new Error(`${TABLE}.${STATUS.name} is ${s.charset} / ${s.collation}, expected ${STATUS.charset} / ${STATUS.collation} — the MODIFY that rewrites its comment restates both and would change them; not touching it`);
  if (s.comment !== STATUS.new) {
    if (s.comment !== STATUS.old) throw new Error(`${TABLE}.${STATUS.name} has a comment that is neither the one before S5b nor S5b's — read it before changing it:\n  ${s.comment}`);
    todo.push('status');
  }
  return todo;
}

const SAY = { column: `add the column ${COLUMN.name}`, status: `rewrite the comment of ${STATUS.name}` };

async function run(conn, { apply = false, log = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const before = await state(conn);
  const todo = pending(before);
  log(`${TABLE}: ${before.rows} row(s); to do — ${todo.map((t) => SAY[t]).join('; ') || 'nothing'}`);

  if (!todo.length) {
    log(`\nGO — ${TABLE} has ${COLUMN.name} and the comment of ${STATUS.name} names pending; nothing to do.`);
    return { ok: true, changed: [] };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply will ${todo.map((t) => SAY[t]).join(' and ')} (no other change). Next: ${CMD} --apply`);
    return { ok: true, changed: [] };
  }

  if (todo.includes('column')) {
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
    if (pending(now).includes('column')) throw new Error(`${TABLE}.${COLUMN.name} is not there after the ALTER`);
    log(`  ✓ ${COLUMN.name} (every row NULL)`);
  }
  if (todo.includes('status')) {
    const mid = await state(conn);
    // ALGORITHM=INSTANT: a comment-only MODIFY is a metadata change (accepted by MySQL 8.4.11, proven on the scratch
    // engine); stated so that a statement which would rebuild the table is refused instead of run
    await conn.query(`ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`${STATUS.name}\` ${STATUS.ddl} COMMENT ?, ALGORITHM=INSTANT`, [STATUS.new]);
    const now = await state(conn);
    if (now.shape !== mid.shape) throw new Error(`${TABLE} changed shape at ${STATUS.name}:\nwas\n${mid.shape}\nnow\n${now.shape}`);
    if (now.keys !== mid.keys) throw new Error(`the keys of ${TABLE} changed at ${STATUS.name}: were ${mid.keys}, now ${now.keys}`);
    if (now.rows !== mid.rows) throw new Error(`${TABLE} had ${mid.rows} row(s), now ${now.rows}`);
    if (now.comments([STATUS.name]) !== mid.comments([STATUS.name])) throw new Error(`a comment other than ${STATUS.name}'s changed`);
    if (now.col.get(STATUS.name).comment !== STATUS.new) throw new Error(`${TABLE}.${STATUS.name} comment is not the new one after the ALTER`);
    log(`  ✓ ${STATUS.name} comment`);
  }
  const left = pending(await state(conn));
  if (left.length) throw new Error(`still to do after the run: ${left.join(', ')}`);
  log(`\nGO — done: ${todo.map((t) => SAY[t]).join(' and ')}; nothing else changed. Next: node scripts/frontDoor.js platform`);
  return { ok: true, changed: todo };
}

module.exports = { run, COLUMN, STATUS, TABLE, assertTestUrl, pending, state };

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
      const testUrl = process.env.HOSTS_S5B_TEST_DB_URL;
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
