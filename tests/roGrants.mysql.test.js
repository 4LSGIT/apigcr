// tests/roGrants.mysql.test.js
//
/**
 * The read-only account's grants on REAL MySQL (lib/roGrants.js,
 * scripts/roGrantsProvision.js) — what only the engine can say: what a grant
 * lets an account read, and what it refuses.
 *
 * ── GATED ON YC_ROGRANTS_MYSQL_URL — SKIPPED OTHERWISE ─────────────────────
 *   YC_ROGRANTS_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_rogrants2_test \
 *     npx jest tests/roGrants.mysql.test.js
 * A local scratch server, as an account that may create databases and
 * accounts, reached by TCP. Judged ONCE by tests/helpers/twinUrl.js checkTwinUrl() (an
 * explicit port that is not 3306, no socket path, a *_test database), plus
 * two rules of its own: a local host, and a database named yc_rogrants…, for
 * it CREATES AND DROPS that database. It also creates and drops the accounts
 * yc_rog2_ro_test, yc_rog2_app_test and yc_rog2_adm_test, and leaves nothing behind.
 *
 *   1. The script, stage by stage, through its exported run(): CHECK, the
 *      refusals, --apply, resuming after a failure at each stage. After it the
 *      read-only account, signed in for real, is refused every withheld table
 *      with errno 1142 in every form listed in REFUSED_FORMS.
 *   2. reconcile / reconcileSoon on the pools production builds
 *      (lib/dbPoolFactory.js), aimed at the scratch server.
 * ONE TEST HOLDS THE SERVER'S BACKUP LOCK for about four seconds: every other
 * suite's DDL on the same server waits meanwhile. Give this one a server of
 * its own while others run.
 * The command-line half of the script (its .env, the proxy) is not run here.
 * Every value is made up; the passwords are random per run.
 */
'use strict';

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_ROGRANTS_MYSQL_URL);
if (!TWIN.ok && process.env.YC_ROGRANTS_MYSQL_URL) {
  console.warn(`[roGrants.mysql] YC_ROGRANTS_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) && /^yc_rogrants/.test(TWIN.config.database) ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...a) => mockAlert(...a) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }), codeOf: jest.requireActual('../lib/platformDb').codeOf }));
// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

const roGrants = require('../lib/roGrants');
const factory = require('../lib/dbPoolFactory');
const script = require('../scripts/roGrantsProvision');

const DENIED = 1142;
const WITHHELD = ['app_settings_versions', 'email_ingest_sources', 'mcp_auth_requests', 'mcp_tokens', 'user_secrets'];
// every way the review found, or could think of, to reach a value; `users` shares `user` with one, `rog_notes` `id` with the others
const SHARED = { app_settings_versions: ['rog_notes', 'id'], user_secrets: ['users', 'user'], mcp_tokens: ['rog_notes', 'id'], mcp_auth_requests: ['rog_notes', 'id'], email_ingest_sources: ['rog_notes', 'id'] };
const SECRET = { app_settings_versions: 'old_value', user_secrets: 'password_hash', mcp_tokens: 'token_hash', mcp_auth_requests: 'request_hash', email_ingest_sources: 'api_key' };
const REFUSED_FORMS = (t) => {
  const [o, col] = SHARED[t];
  const s = SECRET[t];
  return [
    `SELECT ${s} FROM ${t}`, `SELECT * FROM ${t}`, `SELECT COUNT(*) FROM ${t}`, `TABLE ${t}`,
    `SELECT o.${col} FROM ${o} o JOIN ${t} USING (${col})`,
    `SELECT o.${col} FROM ${o} o LEFT JOIN ${t} USING (${col})`,
    `SELECT ${col} FROM ${o} NATURAL JOIN ${t}`,
    `SELECT o.${col} FROM ${o} o JOIN ${t} s ON s.${col} = o.${col} WHERE s.${s} LIKE 'a%'`,
    `SELECT ${col} FROM ${o} WHERE ${col} IN (SELECT ${col} FROM ${t})`,
    `SELECT (SELECT ${s} FROM ${t} LIMIT 1)`,
    `SELECT x.v FROM (SELECT ${s} AS v FROM ${t}) x`,
    `SELECT ${col} FROM ${o} UNION SELECT ${s} FROM ${t}`,
    `EXPLAIN SELECT * FROM ${t} WHERE ${s} = 'x'`,
    `EXPLAIN FORMAT=TREE SELECT * FROM ${t}`, `EXPLAIN FORMAT=JSON SELECT * FROM ${t}`, `EXPLAIN ANALYZE SELECT * FROM ${t}`,
    `EXPLAIN FORMAT=TREE SELECT 1 FROM ${o} JOIN ${t} USING (${col})`, `EXPLAIN FORMAT=JSON SELECT 1 FROM ${o} NATURAL JOIN ${t}`,
    `SHOW CREATE TABLE ${t}`, `SHOW COLUMNS FROM ${t}`, `DESCRIBE ${t}`, `SHOW INDEX FROM ${t}`,
  ];
};

suite('the read-only account reads table by table — real engine', () => {
  jest.setTimeout(60000);
  const RO = 'yc_rog2_ro_test';
  const APP = 'yc_rog2_app_test';
  const ADM = 'yc_rog2_adm_test';
  const admA = `'${ADM}'@'%'`;
  const roA = `'${RO}'@'%'`;
  const appA = `'${APP}'@'%'`;
  const pw = { [RO]: crypto.randomBytes(12).toString('hex'), [APP]: crypto.randomBytes(12).toString('hex'), [ADM]: crypto.randomBytes(12).toString('hex') };
  const ENV = { user_ro: RO, password_ro: 'set', K_SERVICE: 'svc', ENVIRONMENT: 'production' };
  const DB = TWIN.ok ? TWIN.config.database : '';
  const dbQ = `\`${DB}\``;
  let boot; let root; let out;
  let open = []; let pools = [];

  const as = async (user) => { const c = await mysql.createConnection({ ...TWIN.config, user, password: pw[user], timezone: 'Z' }); c.on('error', () => {}); open.push(c); return c; };
  const poolOf = (build, user) => {
    const p = factory[build]({ target: { config: { host: TWIN.config.host, port: TWIN.config.port } }, user, password: pw[user], database: DB });
    pools.push(p);
    return p;
  };
  const appPool = () => poolOf('buildMain', APP);
  const roPool = () => poolOf('buildReadonly', RO);
  const optsOf = (apply, extra) => ({ apply, roUser: RO, roHost: '%', appUser: APP, appHost: '%', proveAs: () => as(RO), log: (l) => out.push(l), ...extra });
  const run = (apply, extra, conn = root) => { out = []; return script.run(conn, optsOf(apply, extra)); };
  const verdicts = () => out.join('\n').split('\n').filter((l) => /^(GO|GO-PENDING|NO-GO) /.test(l));
  const errnoOf = async (p) => { try { await p; return 0; } catch (e) { return e.errno || e.code; } };
  const grantsOf = async (a) => (await root.query(`SHOW GRANTS FOR ${a}`))[0].map((r) => Object.values(r)[0]).sort();

  async function dropAccounts() { for (const a of [roA, appA, admA]) await boot.query(`DROP USER IF EXISTS ${a}`); }
  async function closeAll() {
    for (const c of open) c.destroy();
    for (const p of pools) await p.end().catch(() => {});
    open = []; pools = [];
  }

  beforeAll(async () => {
    const { database, ...server } = TWIN.config;
    boot = await mysql.createConnection({ ...server, timezone: 'Z' });
  });
  afterAll(async () => {
    if (!boot) return;
    await closeAll();
    if (root) root.destroy();
    await dropAccounts();
    await boot.query(`DROP DATABASE IF EXISTS ${dbQ}`);
    await boot.end();
  });

  // the two accounts as production has them before the switch
  beforeEach(async () => {
    mockAlert.mockClear();
    await closeAll();
    if (root) root.destroy();
    await dropAccounts();
    await boot.query(`DROP DATABASE IF EXISTS ${dbQ}`);
    await boot.query(`CREATE DATABASE ${dbQ} CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    root = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    root.on('error', () => {});
    for (const sql of [
      'CREATE TABLE users (user tinyint PRIMARY KEY, username varchar(40), email varchar(80), password_version int NOT NULL DEFAULT 0)',
      'CREATE TABLE user_secrets (user tinyint PRIMARY KEY, password_hash varchar(255), reset_token varchar(64), reset_expires datetime)',
      'CREATE TABLE mcp_tokens (id bigint PRIMARY KEY, token_hash char(64), successor_enc text)',
      'CREATE TABLE mcp_auth_requests (id int PRIMARY KEY, request_hash char(64))',
      'CREATE TABLE email_ingest_sources (id int PRIMARY KEY, name varchar(64), api_key varchar(255))',
      'CREATE TABLE app_settings (`key` varchar(64) PRIMARY KEY, value text, is_secret tinyint)',
      'CREATE TABLE app_settings_versions (id int PRIMARY KEY, setting_key varchar(100), old_value text, new_value text)',
      "INSERT INTO app_settings_versions VALUES (1, 'k', 'OLD', 'NEW')",
      'CREATE TABLE cta_links (id int PRIMARY KEY, password_hash varchar(100))',
      'CREATE TABLE rog_notes (id int PRIMARY KEY, body text)',
      'CREATE VIEW rog_view AS SELECT id, body FROM rog_notes',
      "INSERT INTO users VALUES (1, 'a.person', 'a@example.test', 0)",
      "INSERT INTO user_secrets VALUES (1, 'HASH', 'TOKEN', NULL)",
      "INSERT INTO mcp_tokens VALUES (1, 'THASH', NULL)", "INSERT INTO mcp_auth_requests VALUES (1, 'RHASH')",
      "INSERT INTO email_ingest_sources VALUES (1, 'src', 'KEY')", "INSERT INTO rog_notes VALUES (1, 'n')",
    ]) await root.query(sql);
    await root.query(`CREATE USER ${roA} IDENTIFIED BY '${pw[RO]}'`);
    await root.query(`CREATE USER ${appA} IDENTIFIED BY '${pw[APP]}'`);
    await root.query(`GRANT SELECT ON ${dbQ}.* TO ${roA}`);
    await root.query(`GRANT ALL PRIVILEGES ON ${dbQ}.* TO ${appA}`);
  });

  const ORDINARY = ['app_settings', 'cta_links', 'rog_notes', 'rog_view', 'users'];
  const SETTLED_RO = ['GRANT USAGE ON *.* TO `yc_rog2_ro_test`@`%`', ...ORDINARY.map((t) => `GRANT SELECT ON ${dbQ}.\`${t}\` TO \`yc_rog2_ro_test\`@\`%\``)].sort();
  const BEFORE_RO = ['GRANT USAGE ON *.* TO `yc_rog2_ro_test`@`%`', `GRANT SELECT ON ${dbQ}.* TO \`yc_rog2_ro_test\`@\`%\``].sort();
  const expectSettled = async () => {
    expect(await grantsOf(roA)).toEqual(SETTLED_RO);
    expect(await grantsOf(appA)).toContain(`GRANT ALL PRIVILEGES ON ${dbQ}.* TO \`yc_rog2_app_test\`@\`%\` WITH GRANT OPTION`);
  };

  describe('the root script', () => {
    test('CHECK writes nothing, before and after; one verdict line that names the next command', async () => {
      const ro = await as(RO);
      expect((await ro.query('SELECT password_hash FROM user_secrets'))[0]).toEqual([{ password_hash: 'HASH' }]);   // what the switch is for
      const app = await grantsOf(appA);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      expect(verdicts()).toEqual(['GO — CHECK passed, nothing written. Next: once the build with lib/roGrants.js is live, node scripts/roGrantsProvision.js --apply']);
      expect(await grantsOf(roA)).toEqual(BEFORE_RO);
      expect(await grantsOf(appA)).toEqual(app);
      await run(true);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: true });
      expect(verdicts()).toEqual([expect.stringMatching(/^GO — CHECK passed, nothing written: the grants are in place\. CHECK cannot tell .* Next: if the last --apply did not end in GO, node scripts\/roGrantsProvision\.js --apply .*; if it did, nothing$/)]);
      for (const secret of Object.values(pw)) expect(out.join('\n')).not.toContain(secret);
    });

    test('--apply: every withheld table is refused with 1142 in every form; everything else reads; the account still cannot write; a rerun proves it again', async () => {
      const early = await as(RO);                                    // a connection from before the switch
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(verdicts()).toHaveLength(1);
      await expectSettled();
      const ro = await as(RO);
      for (const t of WITHHELD) {
        for (const sql of REFUSED_FORMS(t)) expect([sql, await errnoOf(ro.query(sql))]).toEqual([sql, DENIED]);
        for (const v of ['COLUMNS', 'TABLES', 'STATISTICS']) {
          const [[r]] = await ro.query(`SELECT COUNT(*) AS n FROM information_schema.${v} WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [DB, t]);
          expect([v, t, r.n]).toEqual([v, t, 0]);
        }
      }
      for (const t of ORDINARY) await ro.query(`SELECT * FROM ${t}`);
      expect((await ro.query('SELECT * FROM users'))[0]).toEqual([{ user: 1, username: 'a.person', email: 'a@example.test', password_version: 0 }]);
      expect(await errnoOf(ro.query("INSERT INTO rog_notes VALUES (2, 'x')"))).toBe(DENIED);
      // the connection from before was closed: MySQL would have let it go on reading
      expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).not.toBe(0);
      expect(out.join('\n')).toMatch(/✓ 4\. 1 other open connection\(s\) of the account closed, none left/);
      await expect(run(true)).resolves.toEqual({ ok: true });
      await expectSettled();
    });

    test('why step 4 is there: a connection opened before the revoke keeps the database-wide right until its next USE', async () => {
      const ro = await as(RO);
      await root.query(`GRANT SELECT ON ${dbQ}.users TO ${roA}`);
      await root.query(`REVOKE SELECT ON ${dbQ}.* FROM ${roA}`);
      expect(await errnoOf(ro.query('SELECT * FROM user_secrets'))).toBe(0);
      await ro.query(`USE ${dbQ}`);
      expect(await errnoOf(ro.query('SELECT * FROM user_secrets'))).toBe(DENIED);
    });

    // what the admin may see and close does not matter: the read-only account closes its own connections
    test.each([
      ['without PROCESS (it sees none of them)', [], 0],
      ['with PROCESS, unable to close them', ['PROCESS'], 1],
      ['with both', ['PROCESS', 'CONNECTION_ADMIN'], 1],
    ])('an admin %s: the old connection is closed all the same, GO', async (_n, more, sees) => {
      await root.query(`CREATE USER ${admA} IDENTIFIED BY '${pw[ADM]}'`);
      await root.query(`GRANT ALL PRIVILEGES ON ${dbQ}.* TO ${admA} WITH GRANT OPTION`);
      await root.query(`GRANT SELECT ON mysql.* TO ${admA}`);
      if (more.length) await root.query(`GRANT ${more.join(', ')} ON *.* TO ${admA}`);
      const early = await as(RO);
      const adm = await as(ADM);
      expect((await adm.query('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE USER = ?', [RO]))[0][0].n).toBe(sees);
      if (more.length < 2) expect(await errnoOf(adm.query(`KILL CONNECTION ${early.threadId}`))).toBe(1095);
      await expect(run(true, {}, adm)).resolves.toEqual({ ok: true });
      expect(verdicts()).toEqual([expect.stringMatching(/^GO — /)]);
      expect(out.join('\n')).toMatch(/✓ 4\. 1 other/);
      expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).not.toBe(0);
    });

    test('a closed connection that is listed a moment longer is waited for; the sign-ins of the script are closed', async () => {
      const early = await as(RO);
      const made = [];
      let before = null;
      let killed = false;
      const slow = async () => {
        const c = await as(RO);
        const probe = { destroy: jest.fn(() => c.destroy()), query: async (o) => {
          if (/^KILL/.test(o.sql)) killed = true;
          if (/PROCESSLIST/.test(o.sql) && killed && before) { const old = before; before = null; return old; }
          const r = await c.query(o);
          if (/PROCESSLIST/.test(o.sql) && !killed) before = r;
          return r;
        } };
        made.push(probe);
        return probe;
      };
      await expect(run(true, { proveAs: slow })).resolves.toEqual({ ok: true });
      expect([killed, before]).toEqual([true, null]);
      expect(await errnoOf(early.query('SELECT 1'))).not.toBe(0);
      expect(made.map((p) => p.destroy.mock.calls.length)).toEqual([1, 1]);
    });

    describe('an old connection may still be there: GO-PENDING, not ok; the rerun closes it and reaches GO', () => {
      // the sign-in whose answers about connections are bent; every other statement is the engine's
      const bent = (bend) => async () => { const c = await as(RO); return { destroy: () => c.destroy(), query: (o) => bend(o.sql, () => c.query(o)) }; };
      test.each([
        ['closing is refused', (sql, go) => (/^KILL/.test(sql) ? Promise.reject(Object.assign(new Error('no'), { errno: 1095 })) : go()), /1 connection\(s\) opened before may still read/],
        ['closing says yes and does nothing', (sql, go) => (/^KILL/.test(sql) ? Promise.resolve([{}]) : go()), /1 connection\(s\) opened before/],
        ['the list does not hold the connection that asks', (sql, go) => (/PROCESSLIST/.test(sql) ? Promise.resolve([[]]) : go()), /but connections opened before may still read/],
        ['the list cannot be read', (sql, go) => (/PROCESSLIST/.test(sql) ? Promise.reject(new Error('denied')) : go()), /but connections opened before may still read/],
      ])('%s', async (_n, bend, says) => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const early = await as(RO);
        await expect(run(true, { proveAs: bent(bend) })).resolves.toEqual({ ok: false, pending: true });
        jest.restoreAllMocks();
        expect(verdicts()).toEqual([expect.stringMatching(/^GO-PENDING — .*Next: deploy a new revision .*, then node scripts\/roGrantsProvision\.js --apply$/)]);
        expect(verdicts()[0]).toMatch(says);
        expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).toBe(0);          // it is true: that one still reads
        await expect(run(true)).resolves.toEqual({ ok: true });
        expect(await errnoOf(early.query('SELECT * FROM user_secrets'))).not.toBe(0);
      });
    });

    test('copies and views of a withheld table are withheld too, named, and refused', async () => {
      await root.query('CREATE TABLE users_bak AS SELECT * FROM user_secrets');
      await root.query('CREATE VIEW rog_a AS SELECT 1 AS one');
      await root.query('CREATE VIEW rog_secret_view AS SELECT user, password_hash AS h FROM user_secrets');
      await root.query('CREATE OR REPLACE VIEW rog_a AS SELECT h FROM rog_secret_view');            // a view of the view, no secret column name
      await expect(run(true)).resolves.toEqual({ ok: true });
      const text = out.join('\n');
      expect(text).toMatch(/users_bak {3}← not on the list: column password_hash/);
      expect(text).toMatch(/rog_secret_view {3}← not on the list: view of user_secrets/);
      expect(text).toMatch(/rog_a {3}← not on the list: view of rog_secret_view/);
      expect(await grantsOf(roA)).toEqual(SETTLED_RO);
      const ro = await as(RO);
      for (const t of ['users_bak', 'rog_a', 'rog_secret_view']) {
        for (const sql of [`SELECT * FROM ${t}`, `EXPLAIN SELECT * FROM ${t}`, `SELECT 1 FROM users NATURAL JOIN ${t}`, `SHOW CREATE TABLE ${t}`]) expect([sql, await errnoOf(ro.query(sql))]).toEqual([sql, DENIED]);
      }
    });

    test('the settings: a view of them, a copy by name, a table of the same shape', async () => {
      await root.query('CREATE VIEW rog_set AS SELECT value AS v FROM app_settings');
      await root.query('CREATE TABLE app_settings_bak AS SELECT * FROM app_settings');
      await root.query('CREATE TABLE rog_prefs (id int, is_secret tinyint, new_value text)');
      await root.query('CREATE TABLE rog_flag (id int, is_secret tinyint)');
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(out.join('\n')).toMatch(/app_settings_bak {3}← not on the list: named like app_settings[\s\S]*rog_prefs {3}← not on the list: is_secret beside a value[\s\S]*rog_set {3}← not on the list: view of app_settings\./);
      const ro = await as(RO);
      for (const t of ['rog_set', 'app_settings_bak', 'rog_prefs']) expect([t, await errnoOf(ro.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
      for (const t of ['app_settings', 'rog_flag']) await ro.query(`SELECT * FROM ${t}`);
    });

    test('a copy of the settings with only key and value, a copy of their history, the history renamed: withheld; a copy without the telling column is not seen', async () => {
      await root.query("INSERT INTO app_settings VALUES ('k', 'VAL', 1)");
      await root.query('CREATE TABLE rog_kv AS SELECT `key`, value FROM app_settings');
      await root.query('CREATE TABLE rog_hist AS SELECT * FROM app_settings_versions');
      await root.query('CREATE TABLE rog_blind AS SELECT id, old_value FROM app_settings_versions');
      await expect(run(true)).resolves.toEqual({ ok: true });
      const ro = await as(RO);
      for (const t of ['rog_kv', 'rog_hist']) expect([t, await errnoOf(ro.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
      expect((await ro.query('SELECT old_value FROM rog_blind'))[0]).toEqual([{ old_value: 'OLD' }]);      // the documented limit
    });

    test('grants an earlier hand left — a withheld table, a column list, both kinds, a dropped table — are put right', async () => {
      await root.query('CREATE TABLE rog_old (id int)');
      await root.query(`GRANT SELECT ON ${dbQ}.user_secrets TO ${roA}`);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.mcp_tokens TO ${roA}`);
      await root.query(`GRANT SELECT (user, email) ON ${dbQ}.users TO ${roA}`);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.rog_notes TO ${roA}`);
      await root.query(`GRANT SELECT ON ${dbQ}.rog_notes TO ${roA}`);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.rog_old TO ${roA}`);
      await root.query('DROP TABLE rog_old');
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      await expect(run(true)).resolves.toEqual({ ok: true });
      await expectSettled();
    });

    test('with the database-wide grant already gone, a column grant alone is not "settled"', async () => {
      await run(true);
      await root.query(`GRANT SELECT (id) ON ${dbQ}.rog_notes TO ${roA}`);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      await root.query(`REVOKE SELECT (id) ON ${dbQ}.rog_notes FROM ${roA}`);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: true });
      await root.query(`GRANT SELECT ON ${dbQ}.user_secrets TO ${roA}`);
      await expect(run(false)).resolves.toEqual({ ok: true, settled: false });
      await expect(run(true)).resolves.toEqual({ ok: true });
      await expectSettled();
    });

    test('a database name whose _ was escaped when the grants were made: those rows are the ones changed, none is added', async () => {
      const esc = `\`${DB.replace(/_/g, '\\_')}\``;
      for (const [a, p] of [[roA, 'SELECT'], [appA, 'ALL PRIVILEGES']]) { await root.query(`REVOKE ${p} ON ${dbQ}.* FROM ${a}`); await root.query(`GRANT ${p} ON ${esc}.* TO ${a}`); }
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(await grantsOf(roA)).toEqual(SETTLED_RO);
      expect(await grantsOf(appA)).toEqual([`GRANT ALL PRIVILEGES ON ${esc}.* TO \`yc_rog2_app_test\`@\`%\` WITH GRANT OPTION`, 'GRANT USAGE ON *.* TO `yc_rog2_app_test`@`%`']);
      const app = await as(APP);
      await app.query("INSERT INTO rog_notes VALUES (9, 'the app still writes')");
    });

    describe('it refuses, and changes nothing', () => {
      const cases = [
        ['users still holds a credential column', async () => { await root.query('ALTER TABLE users ADD COLUMN reset_token varchar(64)'); }, {}, /users still has reset_token/],
        ['a withheld table is not there', async () => { await root.query('DROP TABLE mcp_tokens'); }, {}, /has no table mcp_tokens/],
        ['the account can write', async () => { await root.query(`GRANT INSERT ON ${dbQ}.rog_notes TO ${roA}`); }, {}, /holds INSERT on rog_notes, not SELECT alone/],
        ['the account can pass a table on', async () => { await root.query(`GRANT SELECT ON ${dbQ}.rog_notes TO ${roA} WITH GRANT OPTION`); }, {}, /holds SELECT WITH GRANT OPTION on rog_notes/],
        ['the account can write everywhere', async () => { await root.query(`GRANT INSERT ON ${dbQ}.* TO ${roA}`); }, {}, /holds SELECT, INSERT on the whole database/],
        ['a grant it does not expect', async () => { await root.query(`GRANT SELECT ON mysql.time_zone TO ${roA}`); }, {}, /a grant this script does not expect: GRANT SELECT ON `mysql`/],
        ['the app account has nothing', async () => { await root.query(`REVOKE ALL PRIVILEGES ON ${dbQ}.* FROM ${appA}`); }, {}, /is APP_DB_USER the app's account/],
        ['no such app account', async () => {}, { appUser: 'yc_rog2_nobody_test' }, /stopped at reading the grants/],
        ['one name twice', async () => {}, { appUser: RO }, /the same name/],
        ['no way to sign in as the account', async () => {}, { proveAs: null }, /--apply needs user_ro and password_ro/],
        ['a wrong password for the account', async () => {}, { proveAs: () => mysql.createConnection({ ...TWIN.config, user: RO, password: 'wrong' }) }, /stopped at signing in as the read-only account/],
        ['the sign-in is another account', async () => {}, { proveAs: () => as(APP) }, /user_ro signs in as yc_rog2_app_test@%/],
      ];
      test.each(cases)('%s', async (_n, arrange, extra, why) => {
        await arrange();
        const before = [await grantsOf(roA), await grantsOf(appA)];
        await expect(run(true, extra)).resolves.toEqual({ ok: false });
        expect(verdicts()).toEqual([expect.stringMatching(why)]);
        expect(verdicts()[0]).toMatch(/Nothing was changed\. Next: /);
        expect([await grantsOf(roA), await grantsOf(appA)]).toEqual(before);
      });
    });

    describe('a failure at any stage: NO-GO naming it, no ordinary table ever unreadable, and the same command finishes', () => {
      test.each([
        ['the first table grant', /^GRANT SELECT/, 1, 'granting the tables'],
        ['the third table grant', /^GRANT SELECT/, 3, 'granting the tables'],
        ['GRANT OPTION', /^GRANT USAGE/, 1, 'giving the app account GRANT OPTION'],
        ['the revoke', /^REVOKE SELECT ON `[^`]+`\.\*/, 1, 'revoking the database-wide SELECT'],
        ['the grants read back', /^SHOW GRANTS FOR 'yc_rog2_app/, 2, 'the proof'],
      ])('%s', async (_n, re, nth, stage) => {
        let n = 0;
        const written = stage === 'the proof' ? 'Nothing was changed' : 'What was done, if anything, stays';
        const flaky = { threadId: root.threadId, query: (o) => (re.test(o.sql) && (n += 1) === nth ? Promise.reject(new Error('the line went dead')) : root.query(o)) };
        await expect(run(true, {}, flaky)).resolves.toEqual({ ok: false });
        expect(verdicts()).toEqual([expect.stringMatching(new RegExp(`^NO-GO — stopped at ${stage}: the line went dead\\..*Next: .*node scripts/roGrantsProvision\\.js`))]);
        expect(verdicts()[0]).toContain('What was done, if anything, stays');
        const ro = await as(RO);
        for (const t of ORDINARY) await ro.query(`SELECT * FROM ${t}`);
        // failing there again, with the steps before it done by the first run: still not "nothing was changed"
        n = 0;
        await expect(run(true, {}, flaky)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toContain(written);
        await expect(run(true)).resolves.toEqual({ ok: true });
        await expectSettled();
      });

      test('the proof cannot sign in: NO-GO, and the rerun finishes', async () => {
        let n = 0;
        await expect(run(true, { proveAs: () => ((n += 1) === 2 ? Promise.reject(new Error('refused')) : as(RO)) })).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — stopped at the proof: refused\. What was done, if anything, stays.*Next: node scripts\/roGrantsProvision\.js --apply$/);
        await expect(run(true)).resolves.toEqual({ ok: true });
      });

      test('the proof is a real one: a table it can still read is a NO-GO', async () => {
        // the revoke is reported done and is not
        const lying = { threadId: root.threadId, query: (o) => (/^REVOKE SELECT ON `[^`]+`\.\*/.test(o.sql) ? Promise.resolve([{}]) : root.query(o)) };
        await expect(run(true, {}, lying)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*it still holds: the whole database \(SELECT\)/);
        // SHOW GRANTS looks right, the table reads all the same: the forms themselves are what refuses
        await run(true);
        const both = async () => { const c = await as(RO); const r = await mysql.createConnection({ ...TWIN.config }); open.push(r); return { destroy: () => {}, query: (o) => (/^(SHOW GRANTS|SELECT DATABASE|SELECT TABLE_NAME|SELECT ID AS id|KILL)/.test(o.sql) ? c.query(o) : r.query(o)) }; };
        await expect(run(true, { proveAs: both })).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*: SELECT 1 FROM `\w+` was NOT refused/);
      });
      // a sign-in for the proof whose answer to one statement is another error than "refused"
      test('a withheld table that answers with any other error is not proved refused', async () => {
        let n = 0;
        const odd = async () => { const c = await as(RO); const proof = (n += 1) === 2; return { destroy: () => c.destroy(), query: (o) => (proof && /^EXPLAIN SELECT \* FROM `mcp_tokens`/.test(o.sql) ? Promise.reject(Object.assign(new Error('x'), { errno: 1146 })) : c.query(o)) }; };
        await expect(run(true, { proveAs: odd })).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*EXPLAIN SELECT \* FROM `mcp_tokens` was answered with error 1146, not 1142/);
      });

      test('a table grant reported done that is not there is a NO-GO', async () => {
        const lying = { threadId: root.threadId, query: (o) => (/^GRANT SELECT ON .*`rog_notes`/.test(o.sql) ? Promise.resolve([{}]) : root.query(o)) };
        await expect(run(true, {}, lying)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — signed in as .*: not granted: rog_notes \(1\)/);
      });

      test.each([
        ['GRANT OPTION reported given, and not there', (o) => (/^GRANT USAGE/.test(o.sql) ? [{}] : null)],
        ['fewer rights than it had', (o, nth) => (nth === 2 ? [[{ g: `GRANT SELECT ON ${dbQ}.* TO ${appA} WITH GRANT OPTION` }]] : null)],
      ])('the app account at the end — %s: NO-GO', async (_n, bend) => {
        let nth = 0;
        const conn = { threadId: root.threadId, query: async (o) => { if (/^SHOW GRANTS FOR 'yc_rog2_app/.test(o.sql)) nth += 1; return bend(o, /^SHOW GRANTS FOR 'yc_rog2_app/.test(o.sql) ? nth : 0) || root.query(o); } };
        await expect(run(true, {}, conn)).resolves.toEqual({ ok: false });
        expect(verdicts()[0]).toMatch(/^NO-GO — 'yc_rog2_app_test'@'%' does not hold what it held, with GRANT OPTION/);
      });
    });
  });

  describe('the app keeps the grants up to date', () => {
    const switched = async () => { await expect(run(true)).resolves.toEqual({ ok: true }); };

    test('before the switch: RO_GRANTS_OVER, nothing granted', async () => {
      await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', message: expect.stringMatching(/the whole database \(SELECT\)/) });
      expect(await grantsOf(roA)).toEqual(BEFORE_RO);
    });

    test('a table and a view created after the switch are granted by the APP account, on a pool opened before it; then nothing is missing', async () => {
      const app = appPool();
      await app.query('SELECT 1');                                   // this connection signed in without GRANT OPTION
      await switched();
      const roP = roPool();
      await expect(roGrants.reconcile(app, roP, { env: ENV })).resolves.toEqual({ granted: [] });
      await app.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      await app.query('CREATE VIEW rog_late_view AS SELECT id FROM rog_late');
      expect(await errnoOf(roP.query('SELECT * FROM rog_late'))).toBe(DENIED);
      const r = await roGrants.reconcile(app, roP, { env: ENV });
      expect(r.granted).toEqual([`GRANT SELECT ON ${dbQ}.\`rog_late\` TO ${roA}`, `GRANT SELECT ON ${dbQ}.\`rog_late_view\` TO ${roA}`]);
      for (const t of ['rog_late', 'rog_late_view']) expect((await roP.query(`SELECT * FROM ${t}`))[0]).toEqual([]);
      await expect(roGrants.reconcile(app, roP, { env: ENV })).resolves.toEqual({ granted: [] });
      expect(await errnoOf(roP.query('SELECT * FROM user_secrets'))).toBe(DENIED);
      expect(mockAlert).not.toHaveBeenCalled();
      // the low lock wait stayed on the connection that was thrown away
      expect((await app.query('SELECT @@session.lock_wait_timeout = @@global.lock_wait_timeout AS same'))[0]).toEqual([{ same: 1 }]);
    });

    test('a pooled connection that signed in before the revoke: it reads on, freshRights() stops it, and a look does not take it for an over-grant', async () => {
      const roP = roPool();
      const c = await roP.getConnection();
      await c.query('SELECT 1 FROM user_secrets');
      for (const t of ORDINARY) await root.query(`GRANT SELECT ON ${dbQ}.\`${t}\` TO ${roA}`);
      await root.query(`GRANT USAGE ON ${dbQ}.* TO ${appA} WITH GRANT OPTION`);
      await root.query(`REVOKE SELECT ON ${dbQ}.* FROM ${roA}`);
      expect(await errnoOf(c.query('SELECT password_hash FROM user_secrets'))).toBe(0);
      c.release();
      const again = await roP.getConnection();                       // the pool hands the same one out
      expect(again.threadId).toBe(c.threadId);
      expect(await errnoOf(again.query('SELECT password_hash FROM user_secrets'))).toBe(0);
      await roGrants.freshRights(again);
      for (const sql of REFUSED_FORMS('user_secrets')) expect([sql, await errnoOf(again.query(sql))]).toEqual([sql, DENIED]);
      await again.query('SELECT * FROM users');
      again.release();
      const other = roPool();
      await other.query('SELECT 1');
      await expect(roGrants.reconcile(appPool(), other, { env: ENV })).resolves.toEqual({ granted: [] });
    });

    test('the look itself brings its connection up to date (a stale one would see the withheld tables)', async () => {
      const roP = roPool();
      await roP.query('SELECT 1');
      for (const t of ORDINARY) await root.query(`GRANT SELECT ON ${dbQ}.\`${t}\` TO ${roA}`);
      await root.query(`REVOKE SELECT ON ${dbQ}.* FROM ${roA}`);
      expect((await roP.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_secrets'"))[0][0].n).toBe('1');
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).resolves.toEqual({ granted: [] });
    });

    test('GRANT OPTION gone: a look before a query raises one alert, and the query goes on', async () => {
      await switched();
      await root.query(`REVOKE GRANT OPTION ON ${dbQ}.* FROM ${appA}`);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const app = appPool(); const roP = roPool();
      for (const now of [1, 1 + roGrants.SOON_MS]) await expect(roGrants.reconcileSoon(app, roP, { env: ENV, now })).resolves.toEqual({ failed: 'ER_TABLEACCESS_DENIED_ERROR' });
      jest.restoreAllMocks();
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context.code])).toEqual([['ro_grants_failed', 'ER_TABLEACCESS_DENIED_ERROR']]);
    });

    test('a granted table dropped and made again as a copy keeps its grant: reported, by the column', async () => {
      await switched();
      await root.query('DROP TABLE rog_notes');
      await root.query('CREATE TABLE rog_notes AS SELECT * FROM user_secrets');
      const roP = roPool();
      expect(await errnoOf(roP.query('SELECT * FROM rog_notes'))).toBe(0);
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', over: ['rog_notes (column password_hash)', 'rog_view (view of rog_notes)'] });
      await expect(run(true)).resolves.toEqual({ ok: true });
      expect(await errnoOf(roP.query('SELECT * FROM rog_notes'))).toBe(DENIED);
    });

    test('it is GRANT OPTION that lets the app do it: without it the engine refuses, and the table stays unreadable', async () => {
      await switched();
      await root.query(`REVOKE GRANT OPTION ON ${dbQ}.* FROM ${appA}`);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const roP = roPool();
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).rejects.toMatchObject({ errno: DENIED, message: expect.stringMatching(/GRANT command denied/) });
      expect(await errnoOf(roP.query('SELECT * FROM rog_late'))).toBe(DENIED);
    });

    test('a copy or a view made later is not granted; one alert each; the app account sees other people\'s view definitions', async () => {
      await switched();
      const app = appPool(); const roP = roPool();
      await root.query('CREATE TABLE users_bak AS SELECT * FROM user_secrets');
      await root.query('CREATE VIEW rog_v AS SELECT password_hash AS h FROM user_secrets');          // root is its definer
      await expect(roGrants.reconcile(app, roP, { env: ENV })).resolves.toEqual({ granted: [] });
      await roGrants.reconcile(app, roP, { env: ENV });
      expect(mockAlert.mock.calls.map(([, o]) => [o.kind, o.context.table, o.context.why])).toEqual([
        ['ro_grants_withheld', 'rog_v', 'view of user_secrets'], ['ro_grants_withheld', 'users_bak', 'column password_hash'],
      ]);
      for (const t of ['users_bak', 'rog_v']) expect(await errnoOf(roP.query(`SELECT * FROM ${t}`))).toBe(DENIED);
    });

    test('the settings\' history copied, or renamed, and a key / value copy of the settings: not granted, one alert each', async () => {
      await switched();
      await root.query('CREATE TABLE rog_hist AS SELECT * FROM app_settings_versions');
      await root.query('CREATE TABLE rog_kv AS SELECT `key`, value FROM app_settings');
      await root.query('RENAME TABLE app_settings_versions TO rog_moved');
      const roP = roPool();
      await expect(roGrants.reconcile(appPool(), roP, { env: ENV })).resolves.toEqual({ granted: [] });
      expect(mockAlert.mock.calls.map(([, o]) => [o.context.table, o.context.why])).toEqual([['rog_hist', 'column setting_key'], ['rog_kv', 'key beside a value'], ['rog_moved', 'column setting_key']]);
      for (const t of ['rog_hist', 'rog_kv', 'rog_moved']) expect([t, await errnoOf(roP.query(`SELECT * FROM ${t}`))]).toEqual([t, DENIED]);
    });

    test('a table dropped between the look and the GRANT: the engine says 1146, the others are granted', async () => {
      await switched();
      for (const t of ['rog_l1', 'rog_l2', 'rog_l3']) await root.query(`CREATE TABLE ${t} (id int)`);
      const real = appPool();
      const app = { getConnection: async () => { const c = await real.getConnection(); return { threadId: c.threadId, release: () => c.release(), destroy: () => c.destroy(), query: async (o) => { if (/^GRANT .*rog_l2/.test(o.sql)) await root.query('DROP TABLE rog_l2'); return c.query(o); } }; } };
      const r = await roGrants.reconcile(app, roPool(), { env: ENV });
      expect(r.granted.map((s) => /`(rog_l\d)`/.exec(s)[1])).toEqual(['rog_l1', 'rog_l3']);
      expect(await errnoOf(root.query(`GRANT SELECT ON ${dbQ}.rog_l2 TO ${roA}`))).toBe(1146);
    });

    test('a view whose table is gone does not stop the others', async () => {
      await switched();
      await root.query('CREATE TABLE rog_base (id int)');
      await root.query('CREATE VIEW rog_dangling AS SELECT id FROM rog_base');
      await root.query('DROP TABLE rog_base');
      await root.query('CREATE TABLE rog_late (id int)');
      const roP = roPool();
      await roGrants.reconcile(appPool(), roP, { env: ENV });
      expect((await roP.query('SELECT * FROM rog_late'))[0]).toEqual([]);
    });

    test('alerted before the switch, then a withheld table granted with no restart: alerted, once until it is put right', async () => {
      const app = appPool(); const roP = roPool();
      let now = 1; const look = () => roGrants.reconcileSoon(app, roP, { env: ENV, now: (now += roGrants.SOON_MS) });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      await look();
      await switched();
      await look();
      const told = () => mockAlert.mock.calls.map(([, o]) => o.context.over.join());
      const hand = await as(APP);                                                        // the app account can
      expect(told()).toHaveLength(1);
      for (let i = 2; i <= 3; i += 1) {
        await hand.query(`GRANT SELECT ON user_secrets TO ${roA}`);
        await look(); await look();
        expect(told()).toHaveLength(i);
        expect(told()[i - 1]).toBe('user_secrets');
        await hand.query(`REVOKE SELECT ON user_secrets FROM ${roA}`);
        await expect(look()).resolves.toEqual({ granted: [] });
      }
      jest.restoreAllMocks();
    });

    test('one over-grant turned into another is a new alert: by column, by right, by GRANT OPTION', async () => {
      await switched();
      const roP = roPool(); const app = appPool();
      let now = 1; const look = () => roGrants.reconcileSoon(app, roP, { env: ENV, now: (now += roGrants.SOON_MS) });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const US = `ON ${dbQ}.user_secrets`; const ALL = `ON ${dbQ}.*`;
      for (const sql of [
        `GRANT SELECT (user) ${US} TO ${roA}`, [`REVOKE SELECT (user) ${US} FROM ${roA}`, `GRANT SELECT ${US} TO ${roA}`],
        `GRANT INSERT, UPDATE ${US} TO ${roA}`, [`REVOKE INSERT, UPDATE ${US} FROM ${roA}`, `GRANT SELECT ${US} TO ${roA} WITH GRANT OPTION`],
        [`REVOKE SELECT, GRANT OPTION ${US} FROM ${roA}`, `GRANT SELECT ${ALL} TO ${roA}`], `GRANT UPDATE ${US} TO ${roA}`,
        [`REVOKE UPDATE ${US} FROM ${roA}`, `GRANT SELECT ${ALL} TO ${roA} WITH GRANT OPTION`],
      ]) { for (const s of [].concat(sql)) await root.query(s); await look(); await look(); }
      jest.restoreAllMocks();
      const said = mockAlert.mock.calls.map(([, o]) => o.context.over.filter((t) => /user_secrets|whole/.test(t)).join());
      expect(said).toEqual([
        'user_secrets (SELECT (`user`))', 'user_secrets', 'user_secrets (SELECT, INSERT, UPDATE)', 'user_secrets (SELECT WITH GRANT OPTION)',
        'the whole database (SELECT),user_secrets', 'the whole database (SELECT),user_secrets (UPDATE)', 'the whole database (SELECT WITH GRANT OPTION),user_secrets',
      ]);
    });

    test.each([
      ['a withheld table granted by hand', `GRANT SELECT ON user_secrets TO ${roA}`, /user_secrets/],
      ['a column of one', `GRANT SELECT (user) ON user_secrets TO ${roA}`, /user_secrets/],
      ['a column of an ordinary table', `GRANT SELECT (id) ON rog_notes TO ${roA}`, /rog_notes \(SELECT, SELECT \(`id`\)/],
      ['the database-wide grant given back', `GRANT SELECT ON ${dbQ}.* TO ${roA}`, /the whole database/],
      ['a granted table that gains a secret column', 'ALTER TABLE rog_notes ADD COLUMN api_key varchar(20)', /rog_notes/],
      ['a granted view turned onto a withheld table', 'CREATE OR REPLACE VIEW rog_view AS SELECT api_key AS k FROM email_ingest_sources', /rog_view/],
    ])('over-grant: %s — it throws, grants nothing else and revokes nothing', async (_n, sql, what) => {
      await switched();
      await root.query(sql);
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const before = await grantsOf(roA);
      await expect(roGrants.reconcile(appPool(), roPool(), { env: ENV })).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', message: expect.stringMatching(what) });
      expect(await grantsOf(roA)).toEqual(before);
    });

    test('the lock wait is bounded: behind a held metadata lock the GRANT gives up, the request is let go earlier, and the next look grants', async () => {
      await switched();
      await root.query('CREATE TABLE rog_late (id int PRIMARY KEY)');
      const app = appPool(); const roP = roPool();
      const holder = await mysql.createConnection({ ...TWIN.config }); open.push(holder);
      // a LOCK TABLES on the table itself does not hold a GRANT up …
      await holder.query('LOCK TABLES rog_notes WRITE');
      await root.query(`GRANT SELECT ON ${dbQ}.rog_notes TO ${roA}`);
      await holder.query('UNLOCK TABLES');
      // … the backup lock does (account changes wait for it). It is the whole server's: the wait for it is bounded, and it is held for about four seconds
      await holder.query('SET SESSION lock_wait_timeout = 5');
      await holder.query('LOCK INSTANCE FOR BACKUP');
      try {
        let t0 = Date.now();
        await expect(roGrants.reconcile(app, roP, { env: ENV })).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
        const waited = Date.now() - t0;
        expect(waited).toBeGreaterThanOrEqual(roGrants.GRANT_LOCK_WAIT_S * 1000 - 100);     // it did wait on the lock
        expect(waited).toBeLessThan(roGrants.GRANT_LOCK_WAIT_S * 1000 + 1500);
        jest.spyOn(console, 'error').mockImplementation(() => {});
        t0 = Date.now();
        await expect(roGrants.reconcileSoon(app, roP, { env: ENV, now: 1 })).resolves.toEqual({ late: true });
        expect(Date.now() - t0).toBeLessThan(roGrants.SOON_WAIT_MS + 400);
        await new Promise((r) => setTimeout(r, 1500));                                       // let that GRANT give up
      } finally {
        await holder.query('UNLOCK INSTANCE');
        jest.restoreAllMocks();
      }
      expect(await errnoOf(roP.query('SELECT * FROM rog_late'))).toBe(DENIED);
      await expect(roGrants.reconcileSoon(app, roP, { env: ENV, now: 1 + roGrants.SOON_MS })).resolves.toMatchObject({ granted: [expect.stringContaining('rog_late')] });
      expect((await roP.query('SELECT * FROM rog_late'))[0]).toEqual([]);
    });
  });
});
