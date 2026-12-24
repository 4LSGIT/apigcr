// tests/frontDoorAccountProvision.mysql.test.js
//
/**
 * scripts/frontDoorAccountProvision.js — the front-door operator account.
 *
 * On a REAL MySQL (the grant list and the reading of SHOW GRANTS, which need
 * no database, are tests/frontDoorAccountProvision.test.js):
 *
 * ── GATED ON YC_TEST_MYSQL_URL_FDACCOUNT — SKIPPED OTHERWISE ───────────────
 *   YC_TEST_MYSQL_URL_FDACCOUNT=mysql://root@127.0.0.1:3379/yc_fdaccount_test \
 *     npx jest tests/frontDoorAccountProvision.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root.
 *
 * Created and dropped by the suite: the URL's database (a stand-in tenant:
 * `hosts`, `app_settings`, `brands` lifted from ref/database.sql, plus a
 * `users` table the account must not reach), the registry schema
 * `<its name minus _test>_reg_test` (the DDL of scripts/ycMasterCreate.js),
 * the accounts `yc_fdacct_test`@'%' and @'localhost', `yc_fdacct_none_test`@'%',
 * and the role `yc_fdacct_role_test`.
 *
 * Proven here: CHECK changes nothing; a missing table is a NO-GO; --apply
 * needs a password from env; the account it makes holds exactly the list;
 * THROUGH that account ensureAppHost, ensurePublicHost, ensurePortalHost,
 * ensureClientHost, activateClientHost and switchOffClientHost of
 * scripts/front-door/lib.js write the hosts row and the registry row, with
 * and without a brand, and a sample of statements outside the list (named
 * in the test) is refused by the engine; an existing
 * account is never changed without --rotate; --rotate sets the new password
 * and removes a grant somebody added, the grant option included; a role, or
 * the same name at another host, is refused untouched.
 * Host names are made-up `.example.test` names; passwords are random per run.
 */
'use strict';

const crypto = require('crypto');
const { checkTwinUrl } = require('./helpers/twinUrl');
const P = require('../scripts/frontDoorAccountProvision');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL_FDACCOUNT);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL_FDACCOUNT) {
  console.warn(`[frontDoorAccountProvision.mysql] YC_TEST_MYSQL_URL_FDACCOUNT refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

gated('frontDoorAccountProvision on a real MySQL', () => {
  // jest runs this callback even when the suite is skipped: nothing here may
  // dereference what the gate withheld.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_test' };
  const DB = CONFIG.database;
  const REG = DB.replace(/_test$/, '') + '_reg_test';
  const USER = 'yc_fdacct_test';
  const ACCOUNT = `'${USER}'@'%'`;
  const pw = () => crypto.randomBytes(18).toString('base64url');

  let mysql; let L; let T; let ddl; let root;
  const say = [];
  const log = (s) => say.push(String(s));
  const last = () => say[say.length - 1];
  const opts = (o = {}) => ({ db: DB, registry: REG, userName: USER, userHost: '%', log, ...o });
  const as = (user, password) => mysql.createConnection({ host: CONFIG.host, port: CONFIG.port, user, password, database: DB, timezone: 'Z', connectTimeout: 10000 });
  const exists = async (user = USER) => { const [[r]] = await root.query('SELECT COUNT(*) AS n FROM mysql.user WHERE user = ?', [user]); return Number(r.n) > 0; };
  const denied = async (conn, sql, params) => {
    let code = 'ran';
    try { await conn.query(sql, params); } catch (e) { code = e.code; }
    expect(code).toMatch(/^ER_(TABLEACCESS|DBACCESS|COLUMNACCESS)_DENIED_ERROR$/);
  };

  async function dropAccounts() {
    for (const u of [USER, 'yc_fdacct_none_test']) await root.query(`DROP USER IF EXISTS '${u}'@'%'`);
    await root.query(`DROP USER IF EXISTS '${USER}'@'localhost'`);
    await root.query("DROP ROLE IF EXISTS 'yc_fdacct_role_test'@'%'");
  }

  async function rebuild() {
    await dropAccounts();
    await root.query('DROP DATABASE IF EXISTS `' + REG + '`');
    await root.query('DROP DATABASE IF EXISTS `' + DB + '`');
    await root.query('CREATE DATABASE `' + DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await root.query('USE `' + DB + '`');
    for (const t of T.TABLES) {
      await root.query(T.tableDdl(t));
      for (const a of T.tableAlters(t)) await root.query(a);
    }
    await root.query('CREATE TABLE `users` (`user` int NOT NULL, `username` varchar(32) NOT NULL, PRIMARY KEY (`user`))');
    await root.query('CREATE DATABASE `' + REG + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    for (const [, sql] of ddl('`' + REG + '`')) await root.query(sql);
    await root.query('INSERT INTO `' + REG + '`.`tenants` (id, slug, db_name, status) VALUES (1, ?, ?, ?)', ['firm-one', DB, 'active']);
  }

  beforeAll(async () => {
    mysql = require('mysql2/promise');
    L = require('../scripts/front-door/lib');
    T = require('../scripts/front-door/testDb');
    ({ ddl } = require('../scripts/ycMasterCreate'));
    root = await mysql.createConnection({ host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z', connectTimeout: 10000, multipleStatements: false });
    await root.query('SET SESSION sql_mode = ?', [T.PROD_SQL_MODE]);
  }, 30000);

  beforeEach(async () => { say.length = 0; await rebuild(); }, 30000);

  afterAll(async () => {
    if (!root) return;
    await dropAccounts().catch(() => {});
    await root.query('DROP DATABASE IF EXISTS `' + REG + '`').catch(() => {});
    await root.query('DROP DATABASE IF EXISTS `' + DB + '`').catch(() => {});
    await root.end();
  }, 30000);

  test('CHECK on a server without the account: GO, the five statements printed, nothing created', async () => {
    const r = await P.run(root, opts());
    expect(r.ok).toBe(true);
    expect(last()).toMatch(/^\nGO \(CHECK only\) — nothing was changed/);
    expect(say.filter((l) => /^ {2}GRANT /.test(l))).toHaveLength(5);
    expect(await exists()).toBe(false);
  });

  test('a missing table is a NO-GO that creates nothing, in CHECK and in --apply', async () => {
    await root.query('DROP TABLE `' + REG + '`.`tenant_hosts`');
    for (const apply of [false, true]) {
      const r = await P.run(root, opts({ apply, password: pw() }));
      expect(r.ok).toBe(false);
      expect(last()).toMatch(new RegExp(`^NO-GO — missing: ${REG}\\.tenant_hosts\\. .*scripts/ycMasterCreate\\.js`));
    }
    expect(await exists()).toBe(false);
  });

  test('--apply without a password, or with a short one, is a NO-GO that creates nothing', async () => {
    for (const password of [null, '', 'short-password-19ch']) {
      const r = await P.run(root, opts({ apply: true, password }));
      expect(r.ok).toBe(false);
      expect(last()).toMatch(/NO-GO — --apply needs HOSTS_DB_PASSWORD/);
    }
    expect(await exists()).toBe(false);
  });

  test('--rotate on an account that is not there is a NO-GO', async () => {
    const r = await P.run(root, opts({ apply: true, rotate: true, password: pw() }));
    expect(r.ok).toBe(false);
    expect(last()).toMatch(/NO-GO — .* does not exist; --rotate only changes an existing account/);
    expect(await exists()).toBe(false);
  });

  test('a login that cannot read mysql.user (nor see the registry) is told to run as root, not that a table is missing', async () => {
    const p0 = pw();
    await root.query(`CREATE USER 'yc_fdacct_none_test'@'%' IDENTIFIED BY ?`, [p0]);
    await root.query('GRANT SELECT ON `' + DB + "`.* TO 'yc_fdacct_none_test'@'%'");
    const weak = await as('yc_fdacct_none_test', p0);
    try {
      const r = await P.run(weak, opts({ apply: true, password: pw() }));
      expect(r.ok).toBe(false);
      expect(last()).toMatch(/^NO-GO — this login cannot read mysql\.user/);
    } finally { await weak.end(); }
    expect(await exists()).toBe(false);
  });

  test('--apply makes the account with exactly the list, and never prints the password', async () => {
    const password = pw();
    const r = await P.run(root, opts({ apply: true, password }));
    expect(r.ok).toBe(true);
    expect(last()).toMatch(/^\nGO — .* holds exactly the list/);
    expect(say.join('\n')).not.toContain(password);
    const [shown] = await root.query(`SHOW GRANTS FOR ${ACCOUNT}`);
    expect(P.grantDiff(shown.map((x) => Object.values(x)[0]), P.plan(DB, REG))).toEqual([]);
    expect(shown).toHaveLength(6);
  });

  test('the end state is read back: a GRANT that did not take is a NO-GO, not a GO', async () => {
    // A connection that reports success for one GRANT without running it.
    const lossy = { query: (sql, params) => (/^GRANT .* ON .*`brands`/.test(String(sql)) ? Promise.resolve([{}]) : root.query(sql, params)) };
    const r = await P.run(lossy, opts({ apply: true, password: pw() }));
    expect(r.ok).toBe(false);
    expect(say.join('\n')).toMatch(new RegExp(`! lacks SELECT, UPDATE \\(updated_by\\) on ${DB}\\.brands`));
    expect(last()).toMatch(/^\nNO-GO — the end state is not the list/);
  });

  test('through the account, the real host stages write the hosts row and the registry row', async () => {
    const password = pw();
    expect((await P.run(root, opts({ apply: true, password }))).ok).toBe(true);
    const conn = await as(USER, password);
    try {
      await conn.query('SET SESSION sql_mode = ?', [T.PROD_SQL_MODE]);
      await L.sessionSetup(conn);
      const reg = await L.readRegistry(conn, REG, 'example-platform.test');
      expect(reg).toMatchObject({ on: true, name: REG, tenant: { id: 1, slug: 'firm-one' } });

      const app = await L.ensureAppHost(conn, 'firm.example-platform.test', reg);
      expect(app).toMatchObject({ wrote: true, registry: 'insert' });

      const H = 'www.client-firm.example.test';
      const ID = '0f3a1b2c-4d5e-4f60-8a71-9b2c3d4e5f60';
      const made = await L.ensureClientHost(conn, H, null, ID, reg);
      expect(made.wrote).toBe('row');
      const on = await L.activateClientHost(conn, H, ID, reg);
      expect(on.registry).toBe('status');
      const off = await L.switchOffClientHost(conn, H, reg);
      expect(off.registry).toBe('status');

      // a host OF A BRAND: the stages read the brand's row FOR UPDATE
      await root.query('INSERT INTO `' + DB + "`.`brands` (id, slug, name, active) VALUES (7, 'b7', 'Brand Seven', 1)");
      expect((await L.ensurePublicHost(conn, 'www.brand-seven.example.test', 7, reg)).registry).toBe('insert');
      expect((await L.ensurePortalHost(conn, 'portal.brand-seven.example.test', 7, reg)).registry).toBe('insert');
      const H7 = 'own.brand-seven.example.test';
      const ID7 = '1f3a1b2c-4d5e-4f60-8a71-9b2c3d4e5f61';
      expect((await L.ensureClientHost(conn, H7, 7, ID7, reg)).wrote).toBe('row');
      expect((await L.activateClientHost(conn, H7, ID7, reg)).registry).toBe('status');

      const [hosts] = await root.query('SELECT hostname, status FROM `' + DB + '`.`hosts` ORDER BY hostname');
      const [regRows] = await root.query('SELECT hostname, tenant_id, role, kind, status FROM `' + REG + '`.`tenant_hosts` ORDER BY hostname');
      expect(hosts.map((h) => `${h.hostname}=${h.status}`)).toEqual(['firm.example-platform.test=active', `${H7}=active`, 'portal.brand-seven.example.test=active', 'www.brand-seven.example.test=active', `${H}=off`]);
      expect(regRows.map((h) => `${h.hostname}=${h.tenant_id}/${h.role}/${h.kind}/${h.status}`)).toEqual(['firm.example-platform.test=1/app/platform/active', `${H7}=1/public/custom/active`, 'portal.brand-seven.example.test=1/portal/custom/active', 'www.brand-seven.example.test=1/public/custom/active', `${H}=1/public/custom/off`]);

      // the settings the stages read
      await L.assertSettingsShape(conn);
      await L.readSecrets(conn);
    } finally { await conn.end(); }
  }, 30000);

  test('through the account, everything outside the list is refused by the engine', async () => {
    const password = pw();
    expect((await P.run(root, opts({ apply: true, password }))).ok).toBe(true);
    const conn = await as(USER, password);
    try {
      await denied(conn, 'DELETE FROM hosts');
      await denied(conn, 'DELETE FROM app_settings');
      await denied(conn, 'INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 1)', ['front_door_probe_test', 'x']);
      await denied(conn, 'UPDATE app_settings SET `value` = `value`');
      await denied(conn, 'UPDATE brands SET active = 0');
      await denied(conn, "UPDATE brands SET name = 'x'");
      await denied(conn, 'DELETE FROM brands');
      await denied(conn, 'SELECT * FROM users');
      await denied(conn, 'INSERT INTO brands (id) VALUES (1)');
      await denied(conn, 'UPDATE brands SET id = id');
      await denied(conn, 'SELECT * FROM `' + REG + '`.`tenant_credentials`');
      await denied(conn, 'UPDATE `' + REG + '`.`tenants` SET status = status');
      await denied(conn, 'INSERT INTO `' + REG + "`.`tenants` (id, slug, db_name, status) VALUES (2, 'two', 'two_db', 'active')");
      await denied(conn, 'DELETE FROM `' + REG + '`.`tenant_hosts`');
      await denied(conn, 'CREATE TABLE probe_test (a int)');
      await denied(conn, 'ALTER TABLE hosts ADD COLUMN probe int');
      await denied(conn, 'DROP TABLE hosts');
      await denied(conn, 'SELECT user FROM mysql.user');
      let code = 'ran';
      try { await conn.query(`GRANT SELECT ON \`${DB}\`.\`hosts\` TO 'yc_fdacct_none_test'@'%'`); } catch (e) { code = e.code; }
      expect(code).not.toBe('ran');
    } finally { await conn.end(); }
  }, 30000);

  test('an existing account as it should be: --apply changes nothing, the password included', async () => {
    const password = pw();
    expect((await P.run(root, opts({ apply: true, password }))).ok).toBe(true);
    const r = await P.run(root, opts({ apply: true, password: pw() }));
    expect(r.ok).toBe(true);
    expect(last()).toMatch(/^\nGO — .* already holds exactly the list\. Nothing was changed/);
    const conn = await as(USER, password);       // the FIRST password still opens it
    await conn.end();
    const c = await P.run(root, opts());
    expect(c.ok).toBe(true);
    expect(last()).toMatch(/^\nGO \(CHECK only\) — .* is as it should be/);
  });

  test('the grant option, on a table and on the account itself, is removed by --rotate', async () => {
    expect((await P.run(root, opts({ apply: true, password: pw() }))).ok).toBe(true);
    await root.query('GRANT SELECT ON `' + REG + '`.`tenants` TO ' + ACCOUNT + ' WITH GRANT OPTION');
    await root.query('GRANT USAGE ON *.* TO ' + ACCOUNT + ' WITH GRANT OPTION');
    expect((await P.run(root, opts())).ok).toBe(false);
    expect(say.join('\n')).toMatch(/! holds GRANT OPTION, /);
    const r = await P.run(root, opts({ apply: true, rotate: true, password: pw() }));
    expect(last()).toMatch(/^\nGO — .* holds exactly the list/);
    expect(r.ok).toBe(true);
    const [shown] = await root.query(`SHOW GRANTS FOR ${ACCOUNT}`);
    expect(shown.map((x) => Object.values(x)[0]).join('\n')).not.toMatch(/GRANT OPTION/);
  });

  test('an account holding a role is refused by --rotate BEFORE its password is touched', async () => {
    const first = pw();
    expect((await P.run(root, opts({ apply: true, password: first }))).ok).toBe(true);
    await root.query("CREATE ROLE 'yc_fdacct_role_test'@'%'");
    await root.query("GRANT 'yc_fdacct_role_test'@'%' TO " + ACCOUNT);
    say.length = 0;
    const r = await P.run(root, opts({ apply: true, rotate: true, password: pw() }));
    expect(r.ok).toBe(false);
    expect(last()).toMatch(/NO-GO — .* a grant line this script cannot undo: .*Nothing was changed\.$/);
    expect(say.filter((l) => /^✓/.test(l))).toEqual([]);
    const conn = await as(USER, first);          // the first password still opens it
    await conn.end();
  });

  test('the same name at another host is a NO-GO that changes nothing', async () => {
    await root.query(`CREATE USER '${USER}'@'localhost' IDENTIFIED BY ?`, [pw()]);
    for (const o of [{}, { apply: true, password: pw() }]) {
      const r = await P.run(root, opts(o));
      expect(r.ok).toBe(false);
      expect(last()).toMatch(/^NO-GO — the name yc_fdacct_test is also an account at 'localhost'/);
    }
    const [[n]] = await root.query("SELECT COUNT(*) AS n FROM mysql.user WHERE user = ? AND host = '%'", [USER]);
    expect(Number(n.n)).toBe(0);
  });

  test('a grant somebody added: CHECK and --apply are NO-GO and change nothing; --rotate removes it and sets the new password', async () => {
    const first = pw();
    expect((await P.run(root, opts({ apply: true, password: first }))).ok).toBe(true);
    await root.query('GRANT SELECT ON `' + REG + '`.`tenant_credentials` TO ' + ACCOUNT);
    await root.query('GRANT DELETE ON `' + DB + '`.`hosts` TO ' + ACCOUNT);

    const c = await P.run(root, opts());
    expect(c.ok).toBe(false);
    expect(say.join('\n')).toMatch(new RegExp(`! holds SELECT on ${REG}\\.tenant_credentials, which is not in the list`));
    expect(say.join('\n')).toMatch(new RegExp(`! holds DELETE, INSERT, SELECT, UPDATE on ${DB}\\.hosts; the list says INSERT, SELECT, UPDATE`));
    const a = await P.run(root, opts({ apply: true, password: pw() }));
    expect(a.ok).toBe(false);
    expect(last()).toMatch(/NO-GO — .* never touches an existing account without --rotate/);
    const still = await as(USER, first);
    await still.query('SELECT 1 FROM `' + REG + '`.`tenant_credentials` LIMIT 1');   // unchanged: still readable
    await still.end();

    const second = pw();
    const r = await P.run(root, opts({ apply: true, rotate: true, password: second }));
    expect(r.ok).toBe(true);
    expect(last()).toMatch(/^\nGO — .* holds exactly the list/);
    await expect(as(USER, first)).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
    const conn = await as(USER, second);
    try {
      await denied(conn, 'SELECT 1 FROM `' + REG + '`.`tenant_credentials` LIMIT 1');
      await denied(conn, 'DELETE FROM hosts');
      await conn.query('SELECT COUNT(*) FROM hosts');
    } finally { await conn.end(); }
  }, 30000);
});
