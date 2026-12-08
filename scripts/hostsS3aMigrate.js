#!/usr/bin/env node
// scripts/hostsS3aMigrate.js
//
/**
 * Hosts-routes S3a — the `hosts` table (ref/plans.md "Front door, hosts and
 * routes"). The firm's public hosts stop being the app_settings CSV
 * `landing_hosts` and become rows, read through lib/publicHosts.js. The
 * applied SQL is recorded in ref/migrations/2026-12-08_hosts_s3a.sql.
 *
 * TWO STAGES, on either side of the S3a backend deploy:
 *
 *   node scripts/hostsS3aMigrate.js                    # CHECK — read-only
 *   node scripts/hostsS3aMigrate.js --apply            # BEFORE the backend
 *   node scripts/hostsS3aMigrate.js --retire-setting   # AFTER it is live
 *
 * --apply creates the table and seeds it from the CURRENT value of the
 * setting: the first entry is the primary (links are minted on it), every
 * further entry redirects GET / HEAD to it — exactly what the setting meant,
 * so production behaves the same before and after the backend switches
 * readers. It does NOT touch the setting: the old revision reads it during
 * the rollout, and a rollback needs it. It also corrects the COMMENT of
 * host_routes.host, which still names the setting (a comment-only MODIFY:
 * same type, collation and nullability, asserted before and after).
 *
 * --retire-setting deletes the `landing_hosts` row of app_settings. It
 * refuses unless the commit production runs (GET <app>/api/version) no
 * longer names the setting in lib/firmConfig.js, and unless the table still
 * says what the setting says. To put the row back (a rollback past S3a):
 *   INSERT INTO app_settings (`key`, `value`) VALUES ('landing_hosts', '<the value the run printed>');
 * Give a deploy a few minutes first: /api/version is answered by one
 * instance, while an old one may still be finishing requests.
 *
 * Every stage ends on ONE GO / NO-GO line and is resumable: it reads the live
 * state every time and does only what is left. It refuses when `hosts`
 * already holds public rows that differ from the setting (both are printed)
 * and when an address (host_routes) sits on a host that is not public.
 *
 * One connection, lock_wait_timeout low — the house rule for every migration
 * script, though a CREATE TABLE of a new name waits on nothing.
 */
'use strict';

const path = require('path');

const SETTING = 'landing_hosts';

// [name, COLUMN_TYPE as information_schema reports it, nullable, DDL]
const COLUMNS = [
  ['id', 'int unsigned', false, '`id` int unsigned NOT NULL AUTO_INCREMENT'],
  ['hostname', 'varchar(255)', false, "`hostname` varchar(255) NOT NULL COMMENT 'lower-case host name, no scheme, port or path; unique'"],
  ['role', 'varchar(16)', false, "`role` varchar(16) NOT NULL DEFAULT 'public' COMMENT 'public | app (app-validated). public = a host the firm''s client-facing surface is served on (the landing origin); app = a host of the staff app. Only public rows are read today (lib/publicHosts.js)'"],
  ['is_primary', 'tinyint(1)', false, "`is_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = the host client-facing links are minted on (lib/firmConfig publicUrl) and the target of every redirect to the canonical host. Exactly one active public row should carry it (app-validated); if several or none do, the first by is_primary DESC, id is used and the reader logs it'"],
  ['redirect_to_primary', 'tinyint(1)', false, "`redirect_to_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = GET and HEAD on this host answer 302 to the same URL on the primary host (routes/pageLanding.js); POST is answered in place. 0 = the host serves in place. Ignored on the primary itself'"],
  ['brand_id', 'int unsigned', true, "`brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this host belongs to; NULL = the firm. NOT READ by any code yet. No FK: brands are deactivated, never deleted'"],
  ['status', 'varchar(16)', false, "`status` varchar(16) NOT NULL DEFAULT 'active' COMMENT 'active | off (app-validated). off = kept but not a host of the firm: requests on it are treated as on any unknown host'"],
  ['created_at', 'datetime', false, '`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP'],
  ['updated_at', 'datetime', true, '`updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP'],
];

const CREATE_HOSTS = `CREATE TABLE \`hosts\` (
  ${COLUMNS.map((c) => c[3]).join(',\n  ')},
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_hosts_hostname\` (\`hostname\`),
  KEY \`idx_hosts_brand_id\` (\`brand_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='The host names the firm answers on (lib/publicHosts.js is the one reader). Which hosts are public is a security boundary: authored page HTML serves only on a public host, never on the app host that holds the staff login. Rows are changed in the SU db console; the app picks a change up within 60 s.'`;

// The app's own read as it was at S3a — the end state was proven with it.
const { normalize } = require('../lib/publicHosts');
// FROZEN at S3a: the reader's statement as it was when this script ran. S3c
// changed the live one (brand groups); this script's checks count ONE primary
// over every public row and compare the order with the setting, which is the
// S3a table — no brand rows. It stays the record of its run.
const SELECT_SQL =
  "SELECT id, hostname, is_primary, redirect_to_primary FROM hosts " +
  "WHERE role = 'public' AND status = 'active' ORDER BY is_primary DESC, id";

async function tableExists(conn, name) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
  return Number(r.n) === 1;
}

/**
 * Throws unless a live `hosts` is the table this script creates in what the
 * code depends on: the collation, every column's name, type and nullability
 * (and no other column), an auto-increment primary key on id, the defaults,
 * and a unique key over exactly (hostname). COMMENTs are not compared.
 */
async function assertShape(conn) {
  const [[t]] = await conn.query(
    "SELECT TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'");
  if (!t || t.collation !== 'utf8mb4_general_ci') throw new Error(`hosts has the collation ${t && t.collation}, not utf8mb4_general_ci`);
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
            EXTRA AS extra, COLUMN_KEY AS col_key
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'`);
  const live = new Map(rows.map((r) => [r.name, r]));
  const want = new Map(COLUMNS.map((c) => [c[0], c]));
  for (const [name, [, type, nullable]] of want) {
    const got = live.get(name);
    if (!got) throw new Error(`hosts exists without the column ${name} — not the table this script creates`);
    if (got.type !== type || (got.nullable === 'YES') !== nullable) {
      throw new Error(`hosts.${name} has the wrong shape (${got.type}, nullable ${got.nullable})`);
    }
  }
  for (const name of live.keys()) {
    if (!want.has(name)) throw new Error(`hosts has an unexpected column ${name}`);
  }
  const id = live.get('id');
  if (id.col_key !== 'PRI' || !/auto_increment/i.test(id.extra)) throw new Error('hosts.id is not an auto-increment primary key');
  for (const [name, dflt] of [['role', 'public'], ['is_primary', '0'], ['redirect_to_primary', '0'], ['status', 'active']]) {
    if (live.get(name).dflt !== dflt) {
      throw new Error(`hosts.${name} defaults to ${JSON.stringify(live.get(name).dflt)}, not ${JSON.stringify(dflt)}`);
    }
  }
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`);
  const byName = new Map();
  for (const i of idx) {
    if (!byName.has(i.name)) byName.set(i.name, { unique: Number(i.non_unique) === 0, cols: [] });
    byName.get(i.name).cols.push(i.col);
  }
  const ok = [...byName.values()].some((k) => k.unique && k.cols.join(',') === 'hostname');
  if (!ok) throw new Error('hosts has no unique key over exactly (hostname)');
}

/** The setting's value → the ordered host list the code read from it. */
function hostsOfSetting(value) {
  const out = [];
  for (const part of String(value == null ? '' : value).split(',')) {
    const h = normalize(part);
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

/** What --apply seeds for a host list: the first is the primary, the rest redirect to it. */
function seedRows(list) {
  return list.map((hostname, i) => ({
    hostname, role: 'public', is_primary: i === 0 ? 1 : 0, redirect_to_primary: i === 0 ? 0 : 1, status: 'active',
  }));
}

const describeRow = (r) => `${r.hostname} [${r.status}${Number(r.is_primary) ? ', primary' : ''}${Number(r.redirect_to_primary) ? ', redirects to the primary' : ''}]`;

/** Every public row, in the reader's order (inactive ones included). */
async function publicRows(conn) {
  const [rows] = await conn.query(
    "SELECT id, hostname, role, is_primary, redirect_to_primary, status FROM hosts WHERE role = 'public' ORDER BY is_primary DESC, id");
  return rows.map((r) => ({ ...r, hostname: String(r.hostname), is_primary: Number(r.is_primary), redirect_to_primary: Number(r.redirect_to_primary) }));
}

/** null when the public rows are exactly the seed of `list`; else a message that prints both. */
function seedDifference(rows, list) {
  const want = seedRows(list);
  const same = rows.length === want.length && rows.every((r, i) =>
    r.hostname === want[i].hostname && r.status === want[i].status &&
    r.is_primary === want[i].is_primary && r.redirect_to_primary === want[i].redirect_to_primary);
  if (same) return null;
  return 'hosts already holds public rows that differ from the setting:\n' +
    `  · ${SETTING} says: ${list.join(', ') || '(no host)'}\n` +
    `    which seeds:   ${want.map(describeRow).join('; ') || '(no row)'}\n` +
    `  · hosts holds:   ${rows.map(describeRow).join('; ') || '(no public row)'}\n` +
    'Nothing was changed. Make one match the other by hand, then rerun.';
}

/** null when the ACTIVE public hosts, in the reader's order, are `list` with one primary first. */
function listDifference(rows, list) {
  const active = rows.filter((r) => r.status === 'active');
  const names = active.map((r) => r.hostname);
  const primaries = active.filter((r) => r.is_primary).length;
  if (names.join(',') === list.join(',') && (list.length === 0 || primaries === 1)) return null;
  return 'hosts does not say what the setting says:\n' +
    `  · ${SETTING} says: ${list.join(', ') || '(no host)'}\n` +
    `  · hosts holds:   ${active.map(describeRow).join('; ') || '(no active public row)'}\n` +
    'Nothing was changed.';
}

/** Throws when an address sits on a host outside `list`. */
async function assertAddressesOnPublicHosts(conn, list, log) {
  const [rows] = await conn.query('SELECT host, COUNT(*) AS n FROM host_routes GROUP BY host ORDER BY host');
  const stray = rows.filter((r) => !list.includes(normalize(r.host)));
  if (stray.length) {
    throw new Error('addresses (host_routes) sit on a host that is not a public host:\n' +
      stray.map((r) => `  · ${r.host} — ${r.n} row(s)`).join('\n') +
      `\nThe public hosts are: ${list.join(', ') || '(none)'}. Remove or re-point those rows first.`);
  }
  log(`addresses: ${rows.reduce((a, r) => a + Number(r.n), 0)} row(s) in host_routes, every one on a public host`);
}

// ── host_routes.host: its COMMENT named the setting ("landing_hosts today") ──
const OLD_COMMENT_PHRASE = 'landing_hosts';
const HOST_COMMENT = 'an active public host (`hosts`), lower-case, no scheme or port; never the app host';
const HOST_COLUMN_DDL = 'varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL';

/** host_routes.host and every index of host_routes, as the engine reports them now. */
async function hostColumnState(conn) {
  const [[col]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLLATION_NAME AS collation, COLUMN_DEFAULT AS dflt,
            EXTRA AS extra, ORDINAL_POSITION AS pos, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes' AND COLUMN_NAME = 'host'`);
  if (!col) throw new Error('host_routes has no host column — this is not the expected table');
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes'
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`);
  const keys = idx.map((i) => `${i.name}:${Number(i.non_unique)}:${i.seq}:${i.col}`).join('|');
  const byName = new Map();
  for (const i of idx) {
    if (!byName.has(i.name)) byName.set(i.name, { unique: Number(i.non_unique) === 0, cols: [] });
    byName.get(i.name).cols.push(i.col);
  }
  const uniqueHostPath = [...byName.values()].some((k) => k.unique && k.cols.join(',') === 'host,path');
  return {
    comment: String(col.comment || ''), keys, uniqueHostPath,
    shape: `${col.type}|${col.nullable}|${col.collation}|${col.dflt === null ? 'NULL' : col.dflt}|${col.extra}|${col.pos}`,
  };
}

/** The shape the MODIFY restates. Anything else is refused, not rewritten. */
function assertHostColumnAsExpected(state) {
  if (!/^varchar\(255\)\|NO\|utf8mb4_general_ci\|NULL\|\|\d+$/.test(state.shape)) {
    throw new Error(`host_routes.host is not varchar(255) utf8mb4_general_ci NOT NULL without a default (it is ${state.shape}) — its comment is left alone; correct this script first`);
  }
  if (!state.uniqueHostPath) throw new Error('host_routes has no unique key over exactly (host, path)');
}

/** Comment-only MODIFY of host_routes.host; throws unless nothing else changed. */
async function correctHostComment(conn, before, log) {
  assertHostColumnAsExpected(before);
  await conn.query(`ALTER TABLE \`host_routes\` MODIFY COLUMN \`host\` ${HOST_COLUMN_DDL} COMMENT ?`, [HOST_COMMENT]);
  const after = await hostColumnState(conn);
  if (after.shape !== before.shape) throw new Error(`host_routes.host changed shape: was ${before.shape}, now ${after.shape}`);
  if (after.keys !== before.keys || !after.uniqueHostPath) throw new Error(`the keys of host_routes changed: were ${before.keys}, now ${after.keys}`);
  if (after.comment !== HOST_COMMENT) throw new Error(`host_routes.host comment is ${JSON.stringify(after.comment)} after the ALTER`);
  log('  ✓ corrected the comment of host_routes.host');
}

/** lib/firmConfig.js of `what` must not name the setting. Throws otherwise. */
function assertCodeDoesNotReadSetting(src, what) {
  if (!/const REGISTRY = \{/.test(src)) throw new Error(`${what}: lib/firmConfig.js has no REGISTRY — cannot tell what it reads`);
  if (/['"`]landing_hosts['"`]/.test(src)) {
    throw new Error(`${what} still reads the ${SETTING} setting (lib/firmConfig.js names it) — deleting the row would turn the public hosts off. Deploy hosts-routes S3a first.`);
  }
}

async function liveCodeCheck({ log }) {
  const { execFileSync } = require('child_process');
  const base = (process.env.APP_URL || 'https://app.4lsg.com').replace(/\/+$/, '');
  const res = await fetch(base + '/api/version', { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${base}/api/version answered ${res.status}`);
  const commit = String((await res.json()).commit || '');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${base}/api/version returned no commit`);
  let src;
  try {
    src = execFileSync('git', ['show', `${commit}:lib/firmConfig.js`], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) {
    throw new Error(`production runs ${commit.slice(0, 7)}, which this checkout does not have — run "git fetch" and try again`);
  }
  assertCodeDoesNotReadSetting(src, `production (${commit.slice(0, 7)})`);
  log(`live code: ${commit.slice(0, 7)} does not read the setting`);
}

const CMD = 'node scripts/hostsS3aMigrate.js';

/**
 * The test-database override must not be able to name production: a local
 * server, a port other than 3306 (the Cloud SQL proxy on a dev machine) and a
 * database named *_test. Returns the parsed URL; throws otherwise.
 */
function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('HOSTS_S3A_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

async function run(conn, { apply = false, retire = false, log = console.log, liveCheck = liveCodeCheck } = {}) {
  if (apply && retire) throw new Error('--apply and --retire-setting are two stages — run one at a time');
  await conn.query('SET SESSION lock_wait_timeout = 5');

  // The expected database.
  for (const t of ['app_settings', 'host_routes', 'brands']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database`);
  }

  const [settingRows] = await conn.query('SELECT `value` FROM app_settings WHERE `key` = ?', [SETTING]);
  const hasSetting = settingRows.length === 1;
  const list = hasSetting ? hostsOfSetting(settingRows[0].value) : [];
  log(`${SETTING} setting: ${hasSetting ? JSON.stringify(settingRows[0].value) + ' → ' + (list.join(', ') || '(no host)') : 'no row (already retired, or never set)'}`);

  let has = await tableExists(conn, 'hosts');
  if (has) await assertShape(conn);
  let rows = has ? await publicRows(conn) : [];
  log(`hosts table: ${has ? 'present, shape correct — public rows: ' + (rows.map(describeRow).join('; ') || 'none') : 'to create'}`);

  const hostCol = await hostColumnState(conn);
  const commentPending = hostCol.comment.includes(OLD_COMMENT_PHRASE);
  if (commentPending) assertHostColumnAsExpected(hostCol);
  log(`host_routes.host comment: ${commentPending ? 'still names the ' + SETTING + ' setting — --apply corrects it' : 'does not name the setting — left alone'}`);
  const ALSO = commentPending ? ' It will also correct the comment of host_routes.host.' : '';

  // ── The setting is gone: the table is the only source. Nothing to seed from.
  if (!hasSetting) {
    if (has) {
      await assertAddressesOnPublicHosts(conn, rows.filter((r) => r.status === 'active').map((r) => r.hostname), log);
      if (retire || !commentPending) {
        log(`\nGO — ${retire ? 'the setting is already retired' : 'the setting is retired and hosts is the source'}; nothing left to do.`);
        return { ok: true };
      }
      if (!apply) {
        log(`\nGO — CHECK passed, nothing written. The setting is retired and hosts is the source; --apply will correct the comment of host_routes.host. Next: ${CMD} --apply`);
        return { ok: true };
      }
      await correctHostComment(conn, hostCol, log);
      log('\nGO — the comment of host_routes.host is corrected; nothing else left to do.');
      return { ok: true };
    }
    await assertAddressesOnPublicHosts(conn, [], log);
    if (!apply) {
      log(retire
        ? `\nGO — there is no ${SETTING} row to retire. (hosts does not exist yet: ${CMD} --apply)`
        : `\nGO — CHECK passed, nothing written. No ${SETTING} row: --apply will create hosts EMPTY (no public host).${ALSO} Next: ${CMD} --apply`);
      return { ok: true };
    }
  }

  // ── Compare what is there with what the setting says.
  const mustSeed = hasSetting && rows.length === 0 && list.length > 0;
  if (hasSetting) {
    if (has && rows.length) {
      const diff = retire ? listDifference(rows, list) : seedDifference(rows, list);
      if (diff) throw new Error(diff);
    }
    await assertAddressesOnPublicHosts(conn, list, log);
  }

  if (retire) {
    if (!has || mustSeed) throw new Error(`hosts is not seeded yet — run ${CMD} --apply (and deploy hosts-routes S3a) before retiring the setting`);
    await liveCheck({ log });
    const [[{ n: before }]] = await conn.query('SELECT COUNT(*) AS n FROM app_settings');
    const [del] = await conn.query('DELETE FROM app_settings WHERE `key` = ? LIMIT 1', [SETTING]);
    if (del.affectedRows !== 1) throw new Error(`deleting ${SETTING} changed ${del.affectedRows} rows, expected 1`);
    log(`  ✓ deleted app_settings ${SETTING} (its value was ${JSON.stringify(settingRows[0].value)})`);
    const [[{ n: left }]] = await conn.query('SELECT COUNT(*) AS n FROM app_settings WHERE `key` = ?', [SETTING]);
    if (Number(left) !== 0) throw new Error(`${SETTING} is still in app_settings`);
    const [[{ n: after }]] = await conn.query('SELECT COUNT(*) AS n FROM app_settings');
    if (Number(after) !== Number(before) - 1) throw new Error(`app_settings had ${before} rows, now ${after} — expected exactly one fewer`);
    const [appRead] = await conn.query(SELECT_SQL);
    if (appRead.map((r) => r.hostname).join(',') !== list.join(',')) throw new Error('the app\'s read of hosts changed during the run');
    log(`\nGO — the ${SETTING} setting is retired; hosts is the only source (${list.join(', ') || 'no public host'}).`);
    return { ok: true };
  }

  if (!apply) {
    if (!has || mustSeed) {
      log(`\nGO — CHECK passed, nothing written. --apply will ${has ? '' : 'create hosts and '}seed: ${seedRows(list).map(describeRow).join('; ') || '(no row — the setting names no host)'}.${ALSO} Next: ${CMD} --apply`);
    } else if (commentPending) {
      log(`\nGO — CHECK passed, nothing written. hosts matches the setting; --apply will correct the comment of host_routes.host. Next: ${CMD} --apply`);
    } else {
      log(`\nGO — CHECK passed, hosts matches the setting; nothing left for --apply. After hosts-routes S3a is live: ${CMD} --retire-setting`);
    }
    return { ok: true };
  }

  if (!has) {
    await conn.query(CREATE_HOSTS);
    log('  ✓ created hosts');
    has = true;
  }
  if (mustSeed) {
    // One transaction: a failed run leaves no half list behind.
    await conn.query('START TRANSACTION');
    try {
      for (const r of seedRows(list)) {
        await conn.query(
          'INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, status) VALUES (?, ?, ?, ?, ?)',
          [r.hostname, r.role, r.is_primary, r.redirect_to_primary, r.status]);
      }
      await conn.query('COMMIT');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => {});
      throw err;
    }
    log(`  ✓ seeded ${list.length} public host(s)`);
  }

  if (commentPending) await correctHostComment(conn, hostCol, log);

  // End state, read fresh.
  if ((await hostColumnState(conn)).comment.includes(OLD_COMMENT_PHRASE)) throw new Error('the comment of host_routes.host still names the setting');
  if (!(await tableExists(conn, 'hosts'))) throw new Error('hosts is still missing');
  await assertShape(conn);
  rows = await publicRows(conn);
  const diff = seedDifference(rows, list);
  if (diff) throw new Error('after the run, ' + diff);
  const [appRead] = await conn.query(SELECT_SQL);       // the reader's own statement
  const names = appRead.map((r) => r.hostname);
  if (names.join(',') !== list.join(',')) throw new Error(`the app reads the public hosts as ${names.join(', ') || '(none)'}, the setting says ${list.join(', ') || '(none)'}`);
  const primaries = appRead.filter((r) => Number(r.is_primary) === 1).length;
  if (list.length && primaries !== 1) throw new Error(`${primaries} active public hosts are marked primary, expected exactly 1`);
  if (hasSetting) {
    const [[s]] = await conn.query('SELECT `value` FROM app_settings WHERE `key` = ?', [SETTING]);
    if (!s || s.value !== settingRows[0].value) throw new Error(`the ${SETTING} setting changed during the run`);
  }
  if (!hasSetting) {
    log(`\nGO — hosts exists, empty: there is no ${SETTING} row to seed from (no public host).`);
    return { ok: true };
  }
  log(`\nGO — hosts holds ${names.join(', ') || 'no public host'} (primary first), as the setting does; the setting is untouched. Next: land hosts-routes S3a; once it is live: ${CMD} --retire-setting`);
  return { ok: true };
}

module.exports = {
  run, COLUMNS, CREATE_HOSTS, assertShape, hostsOfSetting, seedRows, assertCodeDoesNotReadSetting, assertTestUrl, SETTING, HOST_COMMENT,
};

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  const retire = process.argv.includes('--retire-setting');
  (async () => {
    let conn;
    try {
      const unknown = process.argv.slice(2).filter((a) => !['--apply', '--retire-setting'].includes(a));
      if (unknown.length) throw new Error(`unknown argument ${unknown.join(' ')} — the stages are --apply and --retire-setting`);
      const testUrl = process.env.HOSTS_S3A_TEST_DB_URL;
      const opts = { apply, retire };
      if (testUrl) {
        assertTestUrl(testUrl);
        conn = mysql.createConnection({ uri: testUrl, timezone: 'Z' }).promise();
        // a test database has no deployment: the working tree stands in for it
        opts.liveCheck = async ({ log }) => {
          assertCodeDoesNotReadSetting(require('fs').readFileSync(path.join(__dirname, '..', 'lib', 'firmConfig.js'), 'utf8'), 'this checkout');
          log('live code: (test database) this checkout does not read the setting');
        };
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
      const r = await run(conn, opts);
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
