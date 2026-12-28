// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds users and app_settings_versions). Runs
// scripts/usersPasswordVersionAdd.js against a real MySQL 8.4: the
// information_schema shape read, the INSTANT ALTER at a named position, the
// session lock_wait_timeout, the table-comment rewrite, the resume from either
// half, the rerun — and then the statements the code runs against the column
// (sign-in's and the step-up's read, the password write, the consent's reads),
// on the real table.
//
// Both tables are built from ref/database.sql as it stands, so the twin
// follows the schema: before the migration has run live the dump lacks the
// column and carries the old table comment; after, the twin drops the column
// and puts the old comment back first, to replay the migration. Every name
// and address is made up (example.test).
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const script = require('../scripts/usersPasswordVersionAdd');

const { checkTwinUrl } = require('./helpers/twinUrl');
const { withLegacyColumns } = require('./helpers/usersLegacyColumns');   // users as it stood when the script ran

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[usersPasswordVersionAdd.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

function ddlOf(table) {
  // Line-based: column COMMENTs carry ';', so a regex to ENGINE=…; truncates.
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (start < 0) throw new Error(`${table} missing from ref/database.sql`);
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;

suite('scripts/usersPasswordVersionAdd.js — real engine', () => {
  let conn;
  const quiet = () => {};
  const column = async () => {
    const [rows] = await conn.query(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('password_hash', 'password_version')
        ORDER BY ORDINAL_POSITION`);
    return rows;
  };
  const tableComment = async () => (await conn.query(
    "SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_settings_versions'"))[0][0].c;

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");   // production's relaxed mode: users has NOT NULL columns without defaults
  });
  afterAll(async () => { if (conn) await conn.end(); });

  beforeEach(async () => {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query('DROP TABLE IF EXISTS users');
    await conn.query('DROP TABLE IF EXISTS app_settings_versions');
    await conn.query(ddlOf('users'));
    await conn.query(ddlOf('app_settings_versions'));
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    await withLegacyColumns(async (sql, p) => (await conn.query(sql, p))[0]);
    const [[has]] = await conn.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password_version'`);
    if (Number(has.n)) await conn.query('ALTER TABLE users DROP COLUMN password_version');
    await conn.query(`ALTER TABLE app_settings_versions COMMENT = ${sqlString(script.VERSIONS_OLD)}`);
    await conn.query(
      `INSERT INTO users (user, username, user_auth, roles, email) VALUES
         (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test'),
         (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test')`);
  });

  test('CHECK writes nothing and says GO', async () => {
    const log = [];
    await expect(script.run(conn, { apply: false, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect((await column()).map((r) => r.name)).toEqual(['password_hash']);
    expect(await tableComment()).toBe(script.VERSIONS_OLD);
    expect(log.join('\n')).toMatch(/password_version: to add[\s\S]*comment: to rewrite[\s\S]*GO — CHECK passed, nothing written/);
  });

  test('--apply adds the column right after password_hash, exact shape, every row 0, rows kept; the table comment is rewritten', async () => {
    await conn.query("INSERT INTO app_settings_versions (setting_key, old_value, new_value, changed_by, changed_via) VALUES ('some_key', 'a', 'b', 6, 'ui')");
    const log = [];
    await script.run(conn, { apply: true, log: (l) => log.push(l) });
    const [ph, at] = await column();
    expect(at).toMatchObject({ name: 'password_version', type: 'int unsigned', nullable: 'NO', dflt: '0', comment: script.COMMENT });
    expect(Number(at.pos)).toBe(Number(ph.pos) + 1);
    const [rows] = await conn.query('SELECT user, email, password_version FROM users ORDER BY user');
    expect(rows).toEqual([{ user: 6, email: 'root.person@firm.example.test', password_version: 0 }, { user: 7, email: 'staff.person@firm.example.test', password_version: 0 }]);
    expect(await tableComment()).toBe(script.VERSIONS_NEW);
    expect((await conn.query('SELECT setting_key, old_value, new_value FROM app_settings_versions'))[0]).toEqual([{ setting_key: 'some_key', old_value: 'a', new_value: 'b' }]);
    expect(log.join('\n')).toMatch(/✓ added password_version[\s\S]*✓ rewrote the comment on app_settings_versions[\s\S]*GO — column live/);
    // the ALTERs ran under the short lock wait, not the year-long global default
    const [[s]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS t');
    expect(Number(s.t)).toBe(5);
  });

  test('a rerun after --apply does nothing and says GO', async () => {
    await script.run(conn, { apply: true, log: quiet });
    const log = [];
    await expect(script.run(conn, { apply: true, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect(log.join('\n')).toMatch(/already there[\s\S]*already current[\s\S]*GO — nothing left to do/);
  });

  test('it resumes from either half: only the column left, or only the comment', async () => {
    await conn.query(`ALTER TABLE app_settings_versions COMMENT = ${sqlString(script.VERSIONS_NEW)}`);
    const a = [];
    await script.run(conn, { apply: true, log: (l) => a.push(l) });
    expect(a.join('\n')).toMatch(/✓ added password_version/);
    expect(a.join('\n')).not.toMatch(/rewrote the comment/);
    expect((await column()).map((r) => r.name)).toEqual(['password_hash', 'password_version']);

    await conn.query(`ALTER TABLE app_settings_versions COMMENT = ${sqlString(script.VERSIONS_OLD)}`);
    await conn.query('UPDATE users SET password_version = 3 WHERE user = 7');   // a password changed since: kept
    const b = [];
    await script.run(conn, { apply: true, log: (l) => b.push(l) });
    expect(b.join('\n')).toMatch(/password_version: already there[\s\S]*✓ rewrote the comment/);
    expect(b.join('\n')).not.toMatch(/✓ added/);
    expect(await tableComment()).toBe(script.VERSIONS_NEW);
    expect((await conn.query('SELECT password_version AS v FROM users WHERE user = 7'))[0][0].v).toBe(3);
  });

  test('a column of the wrong shape, another column comment, or a table comment nobody expected is a NO-GO with nothing written', async () => {
    await conn.query(`ALTER TABLE app_settings_versions COMMENT = 'something a later slice wrote'`);
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/neither the one this script replaces nor the one it writes/);
    expect((await column()).map((r) => r.name)).toEqual(['password_hash']);
    await conn.query(`ALTER TABLE app_settings_versions COMMENT = ${sqlString(script.VERSIONS_OLD)}`);
    await conn.query('ALTER TABLE users ADD COLUMN password_version int unsigned NULL');
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/wrong shape/);
    await conn.query('ALTER TABLE users MODIFY COLUMN password_version int NOT NULL DEFAULT 0');
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/wrong shape/);
    await conn.query("ALTER TABLE users MODIFY COLUMN password_version int unsigned NOT NULL DEFAULT 0 COMMENT 'something else'");
    await expect(script.run(conn, { apply: false, log: quiet })).rejects.toThrow(/wrong shape/);
    expect(await tableComment()).toBe(script.VERSIONS_OLD);
  });

  test('a database that is not the one the script knows is a NO-GO', async () => {
    await conn.query('ALTER TABLE users DROP COLUMN reset_token');
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/not the expected table/);
    await conn.query('ALTER TABLE users ADD COLUMN reset_token varchar(64) NULL');
    await conn.query('DROP TABLE app_settings_versions');
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/not the expected database/);
    expect((await column()).map((r) => r.name)).toEqual(['password_hash']);
  });

  test('the record in ref/migrations holds what runs', () => {
    const rec = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-24_users_password_version.sql'), 'utf8');
    expect(rec).toContain(script.DDL + ';');
    expect(rec).toContain(script.VERSIONS_DDL + ';');
    expect(script.COMMENT.length).toBeLessThanOrEqual(1024);       // a column comment's limit
    expect(script.VERSIONS_NEW.length).toBeLessThanOrEqual(2048);  // a table comment's
    expect(script.VERSIONS_NEW).toContain('services/mcpOauthService.js writeSetting');
  });

  test('the statements the code runs: read with the hash, +1 in the write, a whole number each time, an INSERT that does not name it gets 0', async () => {
    await script.run(conn, { apply: true, log: quiet });
    // sign-in's read and the step-up's (routes/auth.login.js, routes/admin.elevate.js)
    const [[login]] = await conn.query('SELECT user, username, user_type, user_auth, roles, password_hash, password_version FROM users WHERE username = ?', ['staff.person']);
    expect([login.user, login.password_version, typeof login.password_version]).toEqual([7, 0, 'number']);
    const [[elev]] = await conn.query('SELECT password_hash, password_version FROM users WHERE user = ?', [7]);
    expect(elev.password_version).toBe(0);
    // the write (services/mcpOauthTokens.replacePassword), twice
    await conn.query("UPDATE users SET reset_token = 'AnOutstandingLink00001', reset_expires = NOW() + INTERVAL 30 MINUTE WHERE user = 7");
    for (const n of [1, 2]) {
      const [w] = await conn.query('UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires = NULL, password_version = password_version + 1 WHERE user = ?', [`not-a-real-hash-${n}`, 7]);
      expect(w.affectedRows).toBe(1);
      const [[row]] = await conn.query('SELECT password_hash, reset_token, reset_expires, password_version FROM users WHERE user = 7');
      expect(row).toEqual({ password_hash: `not-a-real-hash-${n}`, reset_token: null, reset_expires: null, password_version: n });
    }
    expect((await conn.query('SELECT password_version AS v FROM users WHERE user = 6'))[0][0].v).toBe(0);   // one person's
    // the consent's reads (routes/api.mcpOauthConsent.js, approveRequest)
    const [[gate]] = await conn.query('SELECT user, username, user_auth, roles, user_type, email, recovery_email, password_version FROM users WHERE user = ?', [7]);
    expect(gate.password_version).toBe(2);
    const [[locked]] = await conn.query('SELECT user_auth, password_version FROM users WHERE user = ? FOR SHARE', [7]);
    expect(locked).toEqual({ user_auth: 'authorized', password_version: 2 });
    // the code that is live while the migration runs names its columns: a new user starts at 0
    await conn.query("INSERT INTO users (user, username, user_auth, roles, email) VALUES (9, 'new.person', 'authorized', 'staff', 'new.person@firm.example.test')");
    expect((await conn.query('SELECT password_version AS v FROM users WHERE user = 9'))[0][0].v).toBe(0);
  });
});
