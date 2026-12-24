// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds users). Runs scripts/usersRecoveryEmailAdd.js against a
// real MySQL 8.4: the information_schema shape read, the INSTANT ALTER at a
// named position, the session lock_wait_timeout, the rerun — and then the
// statements routes/auth.recovery.js and routes/auth.password.js run against
// the column, on the real table.
//
// users is built from ref/database.sql as it stands, so the twin follows the
// schema: before the migration has run live, the dump lacks the column (the
// script adds it); after, the dump carries it and the twin drops it first to
// replay the migration. Every name and address is made up (example.test).
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const script = require('../scripts/usersRecoveryEmailAdd');

const { checkTwinUrl } = require('./helpers/twinUrl');
const { withLegacyColumns } = require('./helpers/usersLegacyColumns');   // users as it stood when the script ran

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[usersRecoveryEmailAdd.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

function usersDdl() {
  // Line-based: column COMMENTs carry ';', so a regex to ENGINE=…; truncates.
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `users`'));
  if (start < 0) throw new Error('users missing from ref/database.sql');
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('scripts/usersRecoveryEmailAdd.js — real engine', () => {
  let conn;
  const quiet = () => {};
  const shape = async () => {
    const [rows] = await conn.query(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('email', 'recovery_email')
        ORDER BY ORDINAL_POSITION`);
    return rows;
  };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");   // production's relaxed mode: users has NOT NULL columns without defaults
  });
  afterAll(async () => { if (conn) await conn.end(); });

  beforeEach(async () => {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query('DROP TABLE IF EXISTS users');
    await conn.query(usersDdl());
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    await withLegacyColumns(async (sql, p) => (await conn.query(sql, p))[0]);
    const [[has]] = await conn.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'recovery_email'`);
    if (Number(has.n)) await conn.query('ALTER TABLE users DROP COLUMN recovery_email');
    await conn.query(
      `INSERT INTO users (user, username, user_auth, roles, email) VALUES
         (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test'),
         (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test')`);
  });

  test('CHECK writes nothing and says GO', async () => {
    const log = [];
    await expect(script.run(conn, { apply: false, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect((await shape()).map((r) => r.name)).toEqual(['email']);
    expect(log.join('\n')).toMatch(/recovery_email: to add[\s\S]*GO — CHECK passed, nothing written/);
  });

  test('--apply adds the column right after email, exact shape, every row NULL, rows kept', async () => {
    const log = [];
    await script.run(conn, { apply: true, log: (l) => log.push(l) });
    const [em, rc] = await shape();
    expect(rc).toMatchObject({ name: 'recovery_email', type: 'varchar(254)', nullable: 'YES', dflt: null, comment: script.COMMENT });
    expect(Number(rc.pos)).toBe(Number(em.pos) + 1);
    const [rows] = await conn.query('SELECT user, email, recovery_email FROM users ORDER BY user');
    expect(rows).toEqual([{ user: 6, email: 'root.person@firm.example.test', recovery_email: null }, { user: 7, email: 'staff.person@firm.example.test', recovery_email: null }]);
    expect(log.join('\n')).toMatch(/✓ added recovery_email[\s\S]*GO — column live/);
    // the ALTER ran under the short lock wait, not the year-long global default
    const [[s]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS t');
    expect(Number(s.t)).toBe(5);
  });

  test('a rerun after --apply does nothing and says GO', async () => {
    await script.run(conn, { apply: true, log: quiet });
    const log = [];
    await expect(script.run(conn, { apply: true, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect(log.join('\n')).toMatch(/already there[\s\S]*GO — nothing left to do/);
  });

  test('a column of the wrong shape, or with another comment, is a NO-GO, never silently accepted', async () => {
    await conn.query('ALTER TABLE users ADD COLUMN recovery_email varchar(50) NULL');
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/wrong shape/);
    await conn.query("ALTER TABLE users MODIFY COLUMN recovery_email varchar(254) NULL COMMENT 'something else'");
    await expect(script.run(conn, { apply: false, log: quiet })).rejects.toThrow(/wrong shape/);
  });

  test('a table that is not users as the script knows it is a NO-GO', async () => {
    await conn.query('ALTER TABLE users DROP COLUMN reset_token');
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/not the expected table/);
    expect((await shape()).map((r) => r.name)).toEqual(['email']);
  });

  test('the record in ref/migrations holds what ran: the first ADD, then the comment rewrite the script runs', () => {
    const rec = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-23_users_recovery_email.sql'), 'utf8');
    expect(rec).toContain(script.DDL.replace(script.COMMENT.replace(/'/g, "''"), script.FIRST_COMMENT.replace(/'/g, "''")) + ';');
    expect(rec).toContain(script.RECOMMENT + ';');
    expect(script.DDL).toContain(script.COMMENT.replace(/'/g, "''"));
  });

  test('a column added with its FIRST comment: CHECK says what is left and writes nothing; --apply rewrites only the comment; a rerun does nothing', async () => {
    await conn.query(script.DDL.replace(script.COMMENT.replace(/'/g, "''"), script.FIRST_COMMENT.replace(/'/g, "''")));
    await conn.query("UPDATE users SET recovery_email = 'kept@home.example.test' WHERE user = 7");
    expect((await shape())[1].comment).toBe(script.FIRST_COMMENT);
    const log = [];
    await expect(script.run(conn, { apply: false, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect(log.join('\n')).toMatch(/its first comment[\s\S]*GO — CHECK passed, nothing written/);
    expect((await shape())[1].comment).toBe(script.FIRST_COMMENT);
    const log2 = [];
    await script.run(conn, { apply: true, log: (l) => log2.push(l) });
    const [em, rc] = await shape();
    expect(rc).toMatchObject({ type: 'varchar(254)', nullable: 'YES', dflt: null, comment: script.COMMENT });
    expect(Number(rc.pos)).toBe(Number(em.pos) + 1);
    const [rows] = await conn.query('SELECT user, recovery_email FROM users ORDER BY user');
    expect(rows).toEqual([{ user: 6, recovery_email: null }, { user: 7, recovery_email: 'kept@home.example.test' }]);
    expect(log2.join('\n')).toMatch(/✓ rewrote the comment[\s\S]*GO — the comment is current; no value changed/);
    const log3 = [];
    await script.run(conn, { apply: true, log: (l) => log3.push(l) });
    expect(log3.join('\n')).toMatch(/already there[\s\S]*GO — nothing left to do/);
  });

  test('the statements the routes run: a 254-character address round-trips; set, read, clear; the reset lookup returns it', async () => {
    await script.run(conn, { apply: true, log: quiet });
    const long = `${'a'.repeat(254 - '@home.example.test'.length)}@home.example.test`;
    expect(long.length).toBe(254);
    await conn.query("UPDATE users SET reset_token = 'AnOutstandingLink00001', reset_expires = NOW() + INTERVAL 30 MINUTE WHERE user = 7");
    const [w] = await conn.query('UPDATE users SET recovery_email = ?, reset_token = NULL, reset_expires = NULL WHERE user = ?', [long, 7]);
    expect(w.affectedRows).toBe(1);
    const [[dead]] = await conn.query('SELECT reset_token, reset_expires FROM users WHERE user = 7');
    expect(dead).toEqual({ reset_token: null, reset_expires: null });
    const [[own]] = await conn.query('SELECT user, username, user_auth, roles, email, recovery_email, password_hash FROM users WHERE user = ?', [7]);
    expect(own).toMatchObject({ user: 7, roles: 'staff', recovery_email: long, password_hash: null });
    const [[consent]] = await conn.query('SELECT user, username, user_auth, roles, email, recovery_email FROM users WHERE user = ?', [6]);
    expect(consent).toMatchObject({ user: 6, roles: 'it,su', recovery_email: null });
    // /auth/forgot-password finds the account by username or STAFF address — never by the recovery address
    for (const id of ['staff.person', 'staff.person@firm.example.test']) {
      const [rows] = await conn.query('SELECT user, username, email, recovery_email FROM users WHERE username = ? OR email = ? LIMIT 1', [id, id]);
      expect(rows).toEqual([{ user: 7, username: 'staff.person', email: 'staff.person@firm.example.test', recovery_email: long }]);
    }
    const [none] = await conn.query('SELECT user, username, email, recovery_email FROM users WHERE username = ? OR email = ? LIMIT 1', [long, long]);
    expect(none).toEqual([]);
    await conn.query('UPDATE users SET recovery_email = ?, reset_token = NULL, reset_expires = NULL WHERE user = ?', [null, 7]);
    const [[after]] = await conn.query('SELECT recovery_email FROM users WHERE user = ?', [7]);
    expect(after.recovery_email).toBe(null);
  });
});
