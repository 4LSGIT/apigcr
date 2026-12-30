// tests/alertSinkOwner.mysql.test.js
//
/**
 * Tenancy R2c on a REAL engine — the statements the sink watchdog and the
 * "drift watch could not run" alert send, and the rows they leave
 * (lib/alerting.js _watchSink, _tellDriftWatchBlocked), with the real
 * lib/platformDb.js sinkOwner() under env ALERT_SINK=platform.
 *
 * TWO DATABASES, as production has two stores: the URL's own (the WIRED
 * tenant's) and `<its name without _test>_sink_test` (the platform tenant's),
 * each with the tables these paths touch, built here with the
 * production keys that matter (system_alerts' UNIQUE dedup_key, the
 * general_ci collation of the keys).
 *
 * WHAT A MOCKED DATABASE CANNOT SHOW, and this does:
 *   - the heartbeat is read through mysql2's { sql, values, timeout } form
 *     and comes back as the text the sweep wrote;
 *   - "found again" is decided from rows that alert() itself wrote: the
 *     first finding is a warning row, the next sweep's an error row (the
 *     IN (?, ?, ?, ?) lookup with four parameters), a third in the same hour
 *     writes nothing (INSERT IGNORE on the unique key), and a row of the hour
 *     before counts;
 *   - every row is on the wired store and none on the sink's;
 *   - a sink whose table is gone is read as `unread:ER_NO_SUCH_TABLE`;
 *   - the drift alert's severity is read from the state row the REAL watch
 *     wrote (services/platform/schemaDriftWatch.js, a check run here to its
 *     end, `at` set by JSON_SET on the text column): a failure the day after
 *     a failure is a WARNING once a check has finished in between, and an
 *     error only when none has for more than a day past due; before any
 *     check finished, yesterday's row decides (the IN (?, ?) lookup); at most
 *     one row a day per severity.
 *
 * ── GATED ON YC_TEN_R2C_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────
 *   YC_TEN_R2C_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_r2c_test \
 *     npx jest tests/alertSinkOwner.mysql.test.js
 * A scratch server only (tests/helpers/twinUrl.js refuses port 3306, which is
 * production on a dev machine). It creates and drops ITS OWN tables in its
 * two databases, changes no server global, and shares neither database with
 * another twin. Mutation-checked by jest exit code (R2c report).
 */
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_R2C_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_R2C_MYSQL_URL) {
  console.warn(`[alertSinkOwner.mysql] YC_TEN_R2C_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

jest.setTimeout(60000);

const mockCtl = { wired: null, sink: null };
const mockNoPool = (name) => new Proxy({}, { get: (_t, prop) => { if (prop === 'then' || typeof prop === 'symbol') return undefined; throw new Error(`${name}.${String(prop)}: this suite never uses the process's own pool`); } });
jest.mock('../startup/db', () => mockNoPool('startup/db'));
jest.mock('../startup/dbReadonly', () => mockNoPool('startup/dbReadonly'));
jest.mock('../startup/dbReport', () => mockNoPool('startup/dbReport'));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const tenants = () => require('../lib/tenant');
  return Object.freeze({
    ...real,
    getDb: (t) => (t === tenants().implicit() ? mockCtl.wired : t === tenants().byId(1) ? mockCtl.sink : real.getDb(t)),
    tenantOf: (h) => (h && h === mockCtl.wired ? tenants().implicit() : h && h === mockCtl.sink ? tenants().byId(1) : real.tenantOf(h)),
  });
});

gated('the sink watchdog and the drift watch\'s "could not run" alert, on a real engine', () => {
  const mysql = require('mysql2/promise');
  const tenant = require('../lib/tenant');
  const platform = require('../lib/platformDb');
  const alerting = require('../lib/alerting');

  const TABLES = [
    `CREATE TABLE app_settings (
       \`key\` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
       \`value\` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
       is_secret tinyint(1) NOT NULL DEFAULT '0',
       is_editable tinyint(1) NOT NULL DEFAULT '0',
       updated_at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       PRIMARY KEY (\`key\`)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
    `CREATE TABLE system_alerts (
       id bigint unsigned NOT NULL AUTO_INCREMENT,
       source varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
       kind varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
       group_key varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
       severity enum('info','warning','error','critical') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'error',
       title varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
       message text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
       context json DEFAULT NULL,
       ref_table varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
       ref_id bigint DEFAULT NULL,
       dedup_key varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
       digested_at datetime DEFAULT NULL,
       resolved_at datetime DEFAULT NULL,
       acked_at datetime DEFAULT NULL,
       acked_by varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
       created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (id), UNIQUE KEY uq_sa_dedup (dedup_key), KEY idx_sa_group (group_key)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
    `CREATE TABLE alert_state (
       group_key varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
       first_seen datetime NOT NULL,
       last_seen datetime NOT NULL,
       last_alerted_at datetime DEFAULT NULL,
       occurrence_count int NOT NULL DEFAULT '0',
       PRIMARY KEY (group_key)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
    // what the real drift watch reads besides information_schema, for the one check this suite lets it finish
    `CREATE TABLE field_defs (
       id int NOT NULL AUTO_INCREMENT,
       entity varchar(40) NOT NULL,
       field_key varchar(64) NOT NULL,
       field_type varchar(20) NOT NULL,
       indexed tinyint(1) NOT NULL DEFAULT '0',
       active tinyint(1) NOT NULL DEFAULT '1',
       PRIMARY KEY (id)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
  ];
  const NAMES = ['app_settings', 'system_alerts', 'alert_state', 'field_defs'];
  // jest runs this body to collect the tests of a SKIPPED suite too: nothing the gate withheld is read out here
  const SINK_DB = TWIN.ok ? `${TWIN.config.database.replace(/_test$/, '')}_sink_test` : null;
  const T0 = Date.parse('2026-12-30T10:20:00.000Z');
  const MIN = 60 * 1000;
  let wired;
  let sink;
  let clock;
  let lines;

  const build = async (pool) => {
    for (const name of NAMES) await pool.query(`DROP TABLE IF EXISTS \`${name}\``);
    for (const ddl of TABLES) await pool.query(ddl);
  };
  const rows = async (pool) => (await pool.query('SELECT severity, kind, group_key, dedup_key, context FROM system_alerts ORDER BY id'))[0]
    .map((r) => [r.severity, r.kind, r.group_key, r.dedup_key, typeof r.context === 'string' ? JSON.parse(r.context) : r.context]);
  const beat = (value) => sink.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', ['alert_last_sweep_at', value]);

  beforeAll(async () => {
    const root = await mysql.createConnection({ ...TWIN.config });
    try { await root.query(`CREATE DATABASE IF NOT EXISTS \`${SINK_DB}\``); } finally { await root.end(); }
    wired = mysql.createPool({ ...TWIN.config, connectionLimit: 2, timezone: 'Z' });
    sink = mysql.createPool({ ...TWIN.config, database: SINK_DB, connectionLimit: 2, timezone: 'Z' });
    mockCtl.wired = wired;
    mockCtl.sink = sink;
    tenant._test({ add: { id: 1, slug: 'platform' } });
    process.env.ALERT_SINK = 'platform';
  });
  beforeEach(async () => {
    await build(wired);
    await build(sink);
    platform._test({ sinkOwner: null, reset: true });
    clock = T0;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    lines = [];
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); });
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    delete process.env.ALERT_SINK;
    for (const pool of [wired, sink]) {
      if (!pool) continue;
      for (const name of NAMES) await pool.query(`DROP TABLE IF EXISTS \`${name}\``).catch(() => {});
      await pool.end();
    }
  });

  test('the world: the real sinkOwner() answers the platform tenant, whose handle is the second database', async () => {
    expect(platform.sinkOwner()).toBe(tenant.byId(1));
    expect(platform.platformDb()).toBe(sink);
    expect(platform.owns(wired)).toBe(false);
    const [[a]] = await wired.query('SELECT DATABASE() AS d');
    const [[b]] = await sink.query('SELECT DATABASE() AS d');
    expect([a.d, b.d]).toEqual([TWIN.config.database, SINK_DB]);
  });

  test('a heartbeat as the sweep writes it: fresh raises nothing; stale is a warning row on the wired store, none on the sink\'s', async () => {
    await beat(new Date(T0 - 10 * MIN).toISOString());
    const fresh = {};
    await alerting._watchSink(wired, fresh);
    expect(fresh).toEqual({});
    expect(await rows(wired)).toEqual([]);
    await beat(new Date(T0 - 50 * MIN).toISOString());
    const out = {};
    await alerting._watchSink(wired, out);
    expect(out.sink_watch).toEqual({ code: 'stale', minutes: 50, severity: 'warning' });
    expect(await rows(wired)).toEqual([['warning', 'alert_sink_stale', 'alert_sink:stale', 'alert_sink:stale:warning:2026-12-30T10', { code: 'stale', minutes: 50 }]]);
    expect(await rows(sink)).toEqual([]);
    const [[st]] = await wired.query('SELECT occurrence_count FROM alert_state WHERE group_key = ?', ['alert_sink:stale']);
    expect(st.occurrence_count).toBe(1);
  });

  test('found again is read from the rows alert() wrote: warning, then error, then nothing more in the hour; the next hour an error again', async () => {
    await beat(new Date(T0 - 50 * MIN).toISOString());
    const sev = async () => { const out = {}; await alerting._watchSink(wired, out); return out.sink_watch.severity; };
    expect(await sev()).toBe('warning');
    clock = T0 + 15 * MIN;
    expect(await sev()).toBe('error');
    clock = T0 + 30 * MIN;
    expect(await sev()).toBe('error');
    expect((await rows(wired)).map((r) => [r[0], r[3]])).toEqual([
      ['warning', 'alert_sink:stale:warning:2026-12-30T10'],
      ['error', 'alert_sink:stale:error:2026-12-30T10'],
    ]);
    clock = T0 + 60 * MIN;
    expect(await sev()).toBe('error');
    expect((await rows(wired)).map((r) => r[3])).toEqual(['alert_sink:stale:warning:2026-12-30T10', 'alert_sink:stale:error:2026-12-30T10', 'alert_sink:stale:error:2026-12-30T11']);
    // two hours after the last row, with none in between: a first finding again
    clock = T0 + 4 * 60 * MIN;
    expect(await sev()).toBe('warning');
    expect(await rows(sink)).toEqual([]);
  });

  test('never written, not a time, and a table that is gone', async () => {
    const code = async () => { const out = {}; await alerting._watchSink(wired, out); return out.sink_watch && out.sink_watch.code; };
    expect(await code()).toBe('no_heartbeat');
    await beat('soon');
    expect(await code()).toBe('bad_heartbeat');
    await sink.query('DROP TABLE app_settings');
    expect(await code()).toBe('unread:ER_NO_SUCH_TABLE');
    expect((await rows(wired)).map((r) => [r[0], r[4].code])).toEqual([['warning', 'no_heartbeat'], ['error', 'bad_heartbeat']]);
  });

  test('the drift watch could not run: the severity is read from the state row the real watch wrote', async () => {
    const watch = require('../services/platform/schemaDriftWatch');
    const DAY = 24 * 60 * MIN;
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const told = async (code) => { const out = {}; await alerting._tellDriftWatchBlocked(sink, code, out); return out.schema_drift_not_run; };
    const brief = async () => (await rows(sink)).filter((r) => r[1] === 'schema_drift_not_run').map((r) => [r[0], r[3], r[4].code, r[4].last_finished]);

    // no check has ever finished on this store: a warning the first day, once
    expect(await told('DRIFT_WATCH_HANDLES')).toBe('DRIFT_WATCH_HANDLES');
    await told('DRIFT_WATCH_HANDLES');
    expect(await brief()).toEqual([['warning', 'schema_drift:not_run:warning:2026-12-30', 'DRIFT_WATCH_HANDLES', null]]);
    // the next day, still none: an error (yesterday has its row)
    clock = T0 + DAY;
    await told('TENANT_DB_UNAVAILABLE');
    expect((await brief())[1]).toEqual(['error', 'schema_drift:not_run:error:2026-12-31', 'TENANT_DB_UNAVAILABLE', null]);

    // now a check FINISHES: the real watch, the wired store as the reference and as the one tenant compared
    clock = T0 + DAY + 60 * MIN;
    const ran = await watch.run({ reference: wired, sink }, { tenants: [{ id: 2, slug: 'birch-firm' }], poolFor: () => wired });
    expect(ran).toMatchObject({ ran: true, checked: 1, behind: 0, unread: 0 });
    expect(ran).not.toHaveProperty('reason');
    const finishedAt = new Date(clock).toISOString();
    const [[st]] = await sink.query('SELECT `value` FROM app_settings WHERE `key` = ?', [watch.STATE_KEY]);
    expect(typeof st.value).toBe('string');
    expect(JSON.parse(st.value).at).toBe(finishedAt);

    // a failure the day after: yesterday has an ERROR row, and it is a WARNING — a check finished in between
    clock = T0 + 2 * DAY;
    await told('ER_LOCK_WAIT_TIMEOUT');
    expect((await brief())[2]).toEqual(['warning', `schema_drift:not_run:warning:${day(clock)}`, 'ER_LOCK_WAIT_TIMEOUT', finishedAt]);
    // exactly two days after the check finished: still a warning (and this day's is there: nothing new)
    clock = Date.parse(finishedAt) + 2 * DAY;
    await told('ER_LOCK_WAIT_TIMEOUT');
    expect((await brief()).map((r) => r[0])).toEqual(['warning', 'error', 'warning', 'warning']);
    // a millisecond more: no check for more than a day past due — an error, written beside that day's warning
    clock = Date.parse(finishedAt) + 2 * DAY + 1;
    await told('ER_LOCK_WAIT_TIMEOUT');
    await told('ER_LOCK_WAIT_TIMEOUT');
    expect((await brief()).slice(3)).toEqual([
      ['warning', `schema_drift:not_run:warning:${day(clock)}`, 'ER_LOCK_WAIT_TIMEOUT', finishedAt],
      ['error', `schema_drift:not_run:error:${day(clock)}`, 'ER_LOCK_WAIT_TIMEOUT', finishedAt],
    ]);
    // the state row gone (a new sink): the day before decides again — it has rows, so an error
    await sink.query('DELETE FROM app_settings WHERE `key` = ?', [watch.STATE_KEY]);
    clock += DAY;
    await told('DRIFT_WATCH_HANDLES');
    expect((await brief())[5]).toEqual(['error', `schema_drift:not_run:error:${day(clock)}`, 'DRIFT_WATCH_HANDLES', null]);
    // and with no row the day before: a first day again
    clock += 2 * DAY;
    await told('DRIFT_WATCH_HANDLES');
    expect((await brief())[6]).toEqual(['warning', `schema_drift:not_run:warning:${day(clock)}`, 'DRIFT_WATCH_HANDLES', null]);
    expect(await rows(wired)).toEqual([]);
  });
});
