// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds users, user_secrets, the mcp_* tables, the audit tables
// and user_recovery_pending):
//
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_usersecrets_test npx jest tests/userSecrets.mysql.test.js
//
// Staff credentials are written to `users` and to `user_secrets`
// (lib/userSecrets.js). On a real MySQL 8.4:
//   1. scripts/userSecretsCreate.js — CHECK writes nothing; --apply creates
//      and fills the table in the types `users` has; a rerun picks up what
//      was written to `users` alone since, a change of letter case included;
//      another shape, or a `users` without the columns, is a NO-GO; no hash
//      or token is ever printed.
//   2. every writer, through the real routers on a real pool: after it, both
//      tables hold the same three values for every person — and they are the
//      values that write should have left.
//   3. a copy that fails is the request's failure, and undoes the write whole.
//
// users is built from ref/database.sql as it stands. Stubbed: the mail sender
// and the "is this firm mail" question. Every name, address, hash and token
// is made up.
const fs = require('fs');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');

const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[userSecrets.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

suite('user_secrets — real engine', () => {
  jest.setTimeout(30000);
  const script = require('../scripts/userSecretsCreate');
  const MCP = require('../scripts/mcpOauthP1a1Migrate');
  const OTHERS = ['admin_audit_log', 'jwt_api_audit_log', 'user_recovery_pending'];
  const COLS = 'user, password_hash, reset_token, reset_expires';
  const quiet = () => {};
  const HASH = (n) => `not-a-real-hash-${n}`;
  const LINK = 'AnOutstandingLink00001';
  let pool;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const tableThere = async () => (await q("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_secrets'"))[0].n > 0;
  const apply = async (opts = {}) => {
    const conn = await pool.getConnection();
    try { return await script.run(conn, { apply: true, log: quiet, ...opts }); } finally { conn.release(); }
  };
  /** Both tables, whole, are the same; returns one person's row. */
  const both = async (id) => {
    const a = await q(`SELECT ${COLS} FROM users ORDER BY user`);
    const b = await q(`SELECT ${COLS} FROM user_secrets ORDER BY user`);
    expect(b).toEqual(a);
    return a.find((r) => r.user === id);
  };
  const dropAll = async () => {
    for (const t of [...MCP.TABLES.slice().reverse(), ...OTHERS, 'user_secrets', 'user_secrets_away', 'users']) await q(`DROP TABLE IF EXISTS \`${t}\``);
  };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 4 });
    pool.on('connection', (c) => c.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION', innodb_lock_wait_timeout = 10"));   // production's relaxed mode
  });
  afterAll(async () => { if (pool) { await dropAll(); await pool.end(); } });

  beforeEach(async () => {
    await dropAll();
    const s = schemaFor(['users']);
    for (const sql of [...s.creates, ...s.alters]) await q(sql);
    await q(`INSERT INTO users (user, username, user_auth, roles, email, recovery_email, password_hash, reset_token, reset_expires) VALUES
      (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test', 'root@home.example.test', ?, NULL, NULL),
      (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test', 'staff@home.example.test', ?, ?, NOW() + INTERVAL 30 MINUTE),
      (8, 'idle.person', 'authorized', 'staff', 'idle.person@firm.example.test', NULL, NULL, NULL, NULL)`, [HASH(6), HASH(7), LINK]);
  });

  describe('the script', () => {
    const run = async (doApply) => { const log = []; const r = await apply({ apply: doApply, log: (l) => log.push(l) }); return { r, log: log.join('\n') }; };

    test('CHECK writes nothing; --apply creates the table and copies everyone; a rerun has nothing to do', async () => {
      const check = await run(false);
      expect(check.log).toMatch(/to create, and fill from 3 user\(s\)[\s\S]*GO — CHECK passed, nothing written/);
      expect(await tableThere()).toBe(false);
      const did = await run(true);
      expect(did.log).toMatch(/✓ created user_secrets[\s\S]*3 user\(s\): 0 with no user_secrets row, 0 that differ; 0 row\(s\) with no user[\s\S]*GO — the two tables agree \(0 rows apart\)/);
      expect(await both(7)).toMatchObject({ password_hash: HASH(7), reset_token: LINK, reset_expires: expect.any(Date) });
      expect(await both(8)).toEqual({ user: 8, password_hash: null, reset_token: null, reset_expires: null });
      expect((await run(true)).log).toMatch(/already there, shape verified[\s\S]*GO — the two tables agree \(0 rows apart\), nothing to do/);
      const clean = await run(false);
      expect(clean.r).toEqual({ ok: true, drift: 0 });
      expect(clean.log).toMatch(/GO — the two tables agree \(0 rows apart\), nothing to do/);
    });

    test('the three columns have exactly the type, collation and nullability they have in users', async () => {
      await apply();
      const cols = (t) => q(`SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, COLLATION_NAME AS c, IS_NULLABLE AS nul, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN ('user', 'password_hash', 'reset_token', 'reset_expires') ORDER BY COLUMN_NAME`, [t]);
      expect(await cols('user_secrets')).toEqual(await cols('users'));
      expect(await cols('users')).toHaveLength(4);
    });

    test('a rerun picks up what was written to users alone — a person added, a hash changed only in letter case, a link cleared — and drops a row with no user', async () => {
      await apply();
      await q('UPDATE users SET password_hash = ? WHERE user = 6', [HASH(6).toUpperCase()]);
      await q('UPDATE users SET reset_token = NULL, reset_expires = NULL WHERE user = 7');
      await q("INSERT INTO users (user, username, user_auth, password_hash) VALUES (9, 'new.person', 'authorized', ?)", [HASH(9)]);
      await q('INSERT INTO user_secrets (user, password_hash) VALUES (55, ?)', [HASH(55)]);
      const check = await run(false);
      expect(check.log).toMatch(/4 user\(s\): 1 with no user_secrets row, 2 that differ; 1 row\(s\) with no user[\s\S]*DRIFT — 4 row\(s\) apart, nothing written\.[^\n]*Next: node scripts\/userSecretsCreate\.js --apply$/);
      expect(check.log).not.toMatch(/\bGO\b/);
      expect(check.r).toEqual({ ok: false, drift: 4 });
      expect((await q('SELECT COUNT(*) AS n FROM user_secrets'))[0].n).toBe(4);                 // 6, 7, 8 and the stray: CHECK wrote nothing
      expect((await run(true)).log).toMatch(/removed 1 row\(s\)[\s\S]*GO — the two tables agree/);
      expect((await both(6)).password_hash).toBe(HASH(6).toUpperCase());
      expect((await both(7)).reset_token).toBe(null);
      expect((await both(9)).password_hash).toBe(HASH(9));
    });

    test.each([
      ['one row missing', 'DELETE FROM user_secrets WHERE user = 8'],
      ['one that differs', "UPDATE user_secrets SET reset_token = 'SomeOtherLink000000001' WHERE user = 6"],
      ['one with no user', 'INSERT INTO user_secrets (user) VALUES (55)'],
    ])('CHECK never says GO over a table that differs: %s', async (_n, sql) => {
      await apply();
      await q(sql);
      const c = await run(false);
      expect(c.r).toEqual({ ok: false, drift: 1 });
      expect(c.log).toMatch(/DRIFT — 1 row\(s\) apart/);
      expect(c.log).not.toMatch(/\bGO\b/);
    });

    test('the removal of stray rows locks in the opposite order to the app: it is not even sent unless there is one, and then takes exactly that row', async () => {
      const ran = async () => {
        const conn = await pool.getConnection();
        const sent = [];
        const spy = { query: (sql, params) => { sent.push(String(sql)); return conn.query(sql, params); } };
        try { await script.run(spy, { apply: true, log: quiet }); } finally { conn.release(); }
        return sent;
      };
      const deletes = (sent) => sent.filter((s) => /\bDELETE\b/i.test(s));
      expect(deletes(await ran())).toEqual([]);                      // the first run
      await q('UPDATE users SET password_hash = ? WHERE user = 6', [HASH(66)]);
      const second = await ran();                                   // the run after the deploy, with something to copy
      expect(second).toContain(script.SQL.copy);
      expect(deletes(second)).toEqual([]);
      await q('INSERT INTO user_secrets (user, password_hash) VALUES (55, ?)', [HASH(55)]);
      expect(deletes(await ran())).toEqual([script.SQL.removeOrphans]);
      expect((await q('SELECT user FROM user_secrets ORDER BY user')).map((r) => r.user)).toEqual([6, 7, 8]);
      await both(6);
    });

    test('users is the authority: a value put in user_secrets alone is overwritten, and users is never written', async () => {
      await apply();
      const before = await q('SELECT * FROM users ORDER BY user');
      await q("UPDATE user_secrets SET password_hash = 'not-a-real-hash-other', reset_token = 'SomeOtherLink000000001' WHERE user = 8");
      await apply();
      expect(await both(8)).toMatchObject({ password_hash: null, reset_token: null });
      expect(await q('SELECT * FROM users ORDER BY user')).toEqual(before);
    });

    test('another shape is a NO-GO; so is a users table whose credentials have left it — and the copy is not touched', async () => {
      await q('CREATE TABLE user_secrets (user tinyint NOT NULL PRIMARY KEY, password_hash varchar(255))');
      await expect(apply()).rejects.toThrow(/other columns/);
      await q('DROP TABLE user_secrets');
      await q(script.DDL.replace('COLLATE utf8mb4_bin', 'COLLATE utf8mb4_general_ci'));
      await expect(apply({ apply: false })).rejects.toThrow(/reset_token has the wrong shape/);
      await q('DROP TABLE user_secrets');
      await apply();
      const kept = await q('SELECT * FROM user_secrets ORDER BY user');
      await q('ALTER TABLE users DROP COLUMN password_hash');
      await expect(apply()).rejects.toThrow(/users\.password_hash is not there/);
      expect(await q('SELECT * FROM user_secrets ORDER BY user')).toEqual(kept);
    });

    test('it prints counts, never a hash, a token or a name; and the lock wait is short', async () => {
      const conn = await pool.getConnection();
      try {
        const log = [];
        await script.run(conn, { apply: false, log: (l) => log.push(l) });
        await script.run(conn, { apply: true, log: (l) => log.push(l) });
        await conn.query('UPDATE users SET password_hash = ? WHERE user = 6', [HASH(66)]);
        await script.run(conn, { apply: true, log: (l) => log.push(l) });
        expect(log.length).toBeGreaterThan(6);
        expect(log.join('\n')).not.toMatch(/not-a-real-hash|AnOutstandingLink|\.person/);
        expect(Number((await conn.query('SELECT @@SESSION.lock_wait_timeout AS t'))[0][0].t)).toBe(5);
      } finally { conn.release(); }
    });

    test('the record in ref/migrations holds what ran', () => {
      const rec = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-24_user_secrets_create.sql'), 'utf8');
      for (const sql of [script.DDL, script.SQL.copy, script.SQL.removeOrphans]) expect(rec).toContain(sql + ';');
    });
  });

  describe('every writer, through its real route', () => {
    const bcrypt = require('bcrypt');
    const jwt = require('jsonwebtoken');
    const express = require('express');
    const PW = 'correct horse';
    let server; let base; let mail; let env; let elevation; let realHash;

    beforeAll(() => { realHash = bcrypt.hashSync(PW, 4); });
    beforeEach(async () => {
      const s = schemaFor(OTHERS);
      for (const sql of [...s.creates, ...s.alters]) await q(sql);
      for (const { sql } of MCP.plan()) await q(sql);
      await q('UPDATE users SET password_hash = ? WHERE user IN (6, 7)', [realHash]);
      await apply();
      env = { JWT_SECRET: process.env.JWT_SECRET, JWT_VERSION: process.env.JWT_VERSION };
      process.env.JWT_SECRET = 'user-secrets-twin-secret';
      process.env.JWT_VERSION = '1';
      jest.resetModules();
      const firmConfig = require('../lib/firmConfig');
      const realCfg = firmConfig.cfg;
      jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => ({ email_automations: 'robot@mail.example.test', email_it: 'desk@mail.example.test', app_url: 'https://app.example.test' }[k] ?? realCfg(k)));
      mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
      jest.spyOn(require('../lib/resetAddress'), 'landsInside').mockResolvedValue(false);
      for (const m of ['error', 'warn', 'log']) jest.spyOn(console, m).mockImplementation(() => {});
      elevation = require('../lib/auth.superuser').mintElevationToken(6);
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.db = pool; next(); });
      for (const r of ['auth.password', 'auth.recovery', 'auth.profile', 'admin.users']) app.use(require('../routes/' + r));
      app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
      await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
      base = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise((r) => server.close(r));
    });

    async function call(method, p, body, sub) {
      const headers = { 'content-type': 'application/json' };
      if (sub) {
        const roles = sub === 6 ? ['it', 'su'] : ['staff'];
        headers.authorization = 'Bearer ' + jwt.sign({ sub, username: 'u' + sub, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });
        if (sub === 6) headers['x-su-elevation'] = elevation;
      }
      const r = await fetch(base + p, { method, signal: AbortSignal.timeout(8000), headers, body: JSON.stringify(body || {}) });
      return { status: r.status, json: await r.json() };
    }
    const CLEARED = { reset_token: null, reset_expires: null };
    const profile = (extra) => call('POST', '/api/auth/update-profile', { user_fname: 'Staff', user_lname: 'Person', username: 'staff.person', email: 'staff.person@firm.example.test', phone: '', allow_sms: 0, task_remind_freq: '', ...extra }, 7);

    test('a reset asked for: the token and its expiry; then the reset completed: the new hash, the link gone', async () => {
      expect((await call('POST', '/auth/forgot-password', { identifier: 'idle.person' })).status).toBe(200);
      const asked = await both(8);
      expect(asked.reset_token).toMatch(/^[A-Za-z0-9]{22}$/);
      expect(asked.reset_expires.getTime()).toBeGreaterThan(Date.now() + 55 * 60e3);
      expect(asked.password_hash).toBe(null);
      expect(mail).toHaveBeenCalled();
      expect((await call('POST', '/auth/reset-password', { token: asked.reset_token, new_password: 'a new password' })).status).toBe(200);
      const done = await both(8);
      expect(done).toMatchObject(CLEARED);
      expect(await bcrypt.compare('a new password', done.password_hash)).toBe(true);
    });

    test('one\'s own password changed', async () => {
      expect((await call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7)).status).toBe(200);
      const row = await both(7);
      expect(row).toMatchObject(CLEARED);
      expect(await bcrypt.compare('another one', row.password_hash)).toBe(true);
    });

    test('an admin sets a password', async () => {
      expect((await call('POST', '/api/admin/users/7/set-password', { password: 'set by an admin' }, 6)).status).toBe(200);
      const row = await both(7);
      expect(row).toMatchObject(CLEARED);
      expect(await bcrypt.compare('set by an admin', row.password_hash)).toBe(true);
    });

    test('an admin disables an account: by the button, and by the Edit form', async () => {
      expect((await call('POST', '/api/admin/users/7/disable', {}, 6)).status).toBe(200);
      expect(await both(7)).toEqual({ user: 7, password_hash: null, ...CLEARED });
      await call('POST', '/api/admin/users/8/set-password', { password: 'set by an admin' }, 6);
      expect((await both(8)).password_hash).not.toBe(null);
      expect((await call('PATCH', '/api/admin/users/8', { user_auth: 'disabled' }, 6)).status).toBe(200);
      expect(await both(8)).toEqual({ user: 8, password_hash: null, ...CLEARED });
    });

    test('a staff address changed — by an admin, or by the person — clears the link in both', async () => {
      expect((await call('PATCH', '/api/admin/users/7', { email: 'moved@firm.example.test' }, 6)).status).toBe(200);
      expect(await both(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
      await call('POST', '/auth/forgot-password', { identifier: 'staff.person' });
      expect((await both(7)).reset_token).not.toBe(null);
      expect((await profile({ email: 'again@firm.example.test', current_password: PW })).status).toBe(200);
      expect(await both(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
    });

    test('the recovery address removed, and a new one confirmed: the link is cleared in both', async () => {
      expect((await call('POST', '/api/auth/recovery-email', { recovery_email: '', current_password: PW }, 7)).status).toBe(200);
      expect(await both(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
      await call('POST', '/api/auth/recovery-email', { recovery_email: 'new@home.example.test', current_password: PW }, 7);
      await call('POST', '/auth/forgot-password', { identifier: 'staff.person' });
      expect((await both(7)).reset_token).not.toBe(null);
      const code = /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(mail.mock.calls.filter((c) => /^Confirm your/.test(c[1].subject)).pop()[1].text)[1];
      expect((await call('POST', '/api/auth/recovery-email/confirm', { code }, 7)).status).toBe(200);
      expect(await both(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
    });

    test('a user created, with a password and without: each has a row', async () => {
      const make = (username, extra) => call('POST', '/api/admin/users', { username, user_fname: 'New', user_lname: 'Person', user_initials: 'NP', email: `${username}@firm.example.test`, ...extra }, 6);
      const a = await make('first.new', { password: 'a first password' });
      expect(a.status).toBe(200);
      const row = await both(a.json.user);
      expect(await bcrypt.compare('a first password', row.password_hash)).toBe(true);
      const b = await make('second.new');
      expect(await both(b.json.user)).toEqual({ user: b.json.user, password_hash: null, ...CLEARED });
      expect(b.json.user).toBeGreaterThan(8);
    });

    test('a person with no row yet gets one from their next write', async () => {
      await q('DELETE FROM user_secrets WHERE user = 7');
      expect((await call('POST', '/api/admin/users/7/set-password', { password: 'set by an admin' }, 6)).status).toBe(200);
      expect((await both(7)).password_hash).not.toBe(null);
    });

    test('an edit that touches none of the three leaves them alone in both', async () => {
      const before = await both(7);
      expect((await profile({ user_fname: 'Stef' })).status).toBe(200);
      expect((await call('PATCH', '/api/admin/users/7', { user_fname: 'Steve' }, 6)).status).toBe(200);
      expect(await both(7)).toEqual(before);
    });

    test('the copy cannot be written: every writer fails, and leaves users exactly as it was', async () => {
      await q('DROP TABLE user_secrets');
      const all = () => q('SELECT * FROM users ORDER BY user');
      const before = await all();
      expect((await call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7)).status).toBe(500);
      expect((await call('POST', '/auth/reset-password', { token: LINK, new_password: 'another one' })).status).toBe(500);
      expect((await call('POST', '/api/admin/users/7/set-password', { password: 'another one' }, 6)).status).toBe(500);
      expect(await all()).toEqual(before);
      expect((await call('POST', '/api/admin/users', { username: 'x.new', user_fname: 'X', user_lname: 'New', user_initials: 'XN' }, 6)).status).toBe(500);
      expect(await all()).toEqual(before);                                                       // nobody half-created
      expect((await call('PATCH', '/api/admin/users/7', { email: 'moved@firm.example.test' }, 6)).status).toBe(500);
      expect((await call('PATCH', '/api/admin/users/7', { user_auth: 'disabled' }, 6)).status).toBe(500);
      expect((await call('POST', '/api/admin/users/8/disable', {}, 6)).status).toBe(500);
      expect((await profile({ email: 'again@firm.example.test', current_password: PW })).status).toBe(500);
      expect((await call('POST', '/api/auth/recovery-email', { recovery_email: '', current_password: PW }, 7)).status).toBe(500);
      await call('POST', '/api/auth/recovery-email', { recovery_email: 'new@home.example.test', current_password: PW }, 7);
      const code = /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(mail.mock.calls.filter((c) => /^Confirm your/.test(c[1].subject)).pop()[1].text)[1];
      expect((await call('POST', '/api/auth/recovery-email/confirm', { code }, 7)).status).toBe(500);
      mail.mockClear();
      expect((await call('POST', '/auth/forgot-password', { identifier: 'staff.person' })).status).toBe(200);   // its answer never says
      expect(mail).not.toHaveBeenCalled();                                                       // but no link is mailed, and the failure is logged
      expect(console.error.mock.calls.some((c) => /forgot-password error/.test(String(c[0])))).toBe(true);
      expect(await all()).toEqual(before);
    });

    test('a create that failed can be tried again: the same username is not "already there"', async () => {
      const make = () => call('POST', '/api/admin/users', { username: 'x.new', user_fname: 'X', user_lname: 'New', user_initials: 'XN', password: 'a first password' }, 6);
      await q('RENAME TABLE user_secrets TO user_secrets_away');
      expect((await make()).status).toBe(500);
      await q('RENAME TABLE user_secrets_away TO user_secrets');
      const again = await make();
      expect(again.status).toBe(200);
      expect((await both(again.json.user)).password_hash).not.toBe(null);
    });
  });
});
