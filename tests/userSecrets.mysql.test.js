// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds users, user_secrets, the mcp_* tables, the audit tables
// and user_recovery_pending):
//
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_usersecrets_c1_test npx jest tests/userSecrets.mysql.test.js
//
// Staff credentials live in `user_secrets` (lib/userSecrets.js). On a real
// MySQL 8.4:
//   1. scripts/userSecretsCreate.js — a CHECK that writes nothing: GO when
//      every user has a user_secrets row, however many rows differ; NO-GO
//      otherwise; --apply refuses; no hash or token is ever printed. The
//      recorded SQL builds the table.
//   2. the app, through the real routers on a real pool, twice over: with the
//      three old columns still in `users`, holding OTHER values — every reader
//      follows user_secrets, no writer touches the old columns — and with
//      `users` without them: everything works the same.
//   3. a write that fails, in either table, is the request's failure, and
//      undoes the whole.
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
const { withLegacyColumns, withoutLegacyColumns } = require('./helpers/usersLegacyColumns');

// Everything here runs on the twin's own pool. A module that reached for an app
// pool instead would dial the default port: refused at the require.
for (const m of ['db', 'dbMaster', 'dbReadonly', 'dbReport']) {
  jest.doMock(`../startup/${m}`, () => { throw new Error(`startup/${m} is refused in this suite`); });
}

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
  const HASH = (n) => `not-a-real-hash-${n}`;
  const LINK = 'AnOutstandingLink00001';
  let pool;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const RECORD = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-24_user_secrets_create.sql'), 'utf8');
  const COPY = /^INSERT INTO user_secrets [\s\S]*?;$/m.exec(RECORD)[0].slice(0, -1);
  /** The table as the migration left it: created, and filled from users. */
  const migrate = async () => { await q(script.DDL); await q(COPY); };
  const dropAll = async () => {
    for (const t of [...MCP.TABLES.slice().reverse(), ...OTHERS, 'user_secrets', 'users']) await q(`DROP TABLE IF EXISTS \`${t}\``);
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
    await withLegacyColumns(q);
    await q(`INSERT INTO users (user, username, user_auth, roles, email, recovery_email) VALUES
      (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test', 'root@home.example.test'),
      (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test', 'staff@home.example.test'),
      (8, 'idle.person', 'authorized', 'staff', 'idle.person@firm.example.test', NULL)`);
  });

  describe('the script', () => {
    const run = async (opts = {}) => {
      const conn = await pool.getConnection();
      const log = []; const sent = [];
      const spy = { query: (sql, params) => { sent.push(String(sql)); return conn.query(sql, params); } };
      try { return { r: await script.run(spy, { log: (l) => log.push(l), ...opts }), log: log.join('\n'), sent }; } finally { conn.release(); }
    };
    beforeEach(async () => {                                   // as `users` stood when the recorded SQL ran
      await q('UPDATE users SET password_hash = ? WHERE user = 6', [HASH(6)]);
      await q('UPDATE users SET password_hash = ?, reset_token = ?, reset_expires = NOW() + INTERVAL 30 MINUTE WHERE user = 7', [HASH(7), LINK]);
    });
    const everything = async () => [await q('SELECT * FROM users ORDER BY user'), await q('SELECT * FROM user_secrets ORDER BY user')];

    test('the recorded SQL creates the table in the types users has, and copies everyone; CHECK is GO', async () => {
      expect(RECORD).toContain(script.DDL + ';');
      await migrate();
      const rows = await q(`SELECT ${COLS} FROM user_secrets ORDER BY user`);
      expect(rows).toEqual(await q(`SELECT ${COLS} FROM users ORDER BY user`));
      expect(rows[1]).toMatchObject({ user: 7, password_hash: HASH(7), reset_token: LINK, reset_expires: expect.any(Date) });
      const cols = (t) => q(`SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, COLLATION_NAME AS c, IS_NULLABLE AS nul, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN ('user', 'password_hash', 'reset_token', 'reset_expires') ORDER BY COLUMN_NAME`, [t]);
      expect(await cols('user_secrets')).toEqual(await cols('users'));
      expect(await cols('users')).toHaveLength(4);
      const c = await run();
      expect(c.r).toEqual({ ok: true, missing: 0 });
      expect(c.log).toMatch(/3 user\(s\): 0 with no user_secrets row, 0 that differ; 0 row\(s\) with no user\n\nGO — every user has a user_secrets row\.$/);
      expect(c.log).not.toMatch(/NO-GO/);
    });

    test('a user with no row: NO-GO with the number, and it writes nothing', async () => {
      await migrate();
      await q('DELETE FROM user_secrets WHERE user IN (6, 8)');
      const before = await everything();
      const c = await run();
      expect(c.r).toEqual({ ok: false, missing: 2 });
      expect(c.log).toMatch(/\nNO-GO — 2 user\(s\) with no user_secrets row, nothing written\./);
      expect(c.log).not.toMatch(/(?<!NO-)GO\b/);
      expect(c.sent.filter((x) => !/^\s*(?:SELECT|SET SESSION lock_wait_timeout)\b/.test(x))).toEqual([]);
      expect(await everything()).toEqual(before);
    });

    test.each([
      ['another password', 'UPDATE user_secrets SET password_hash = ? WHERE user = 6', [HASH(66)], 1],
      ['letter case alone', 'UPDATE user_secrets SET password_hash = UPPER(password_hash), reset_token = LOWER(reset_token)', [], 2],
      ['another expiry', 'UPDATE user_secrets SET reset_expires = reset_expires + INTERVAL 1 SECOND WHERE user = 7', [], 1],
    ])('rows that differ are counted, as information: %s — still GO', async (_n, sql, params, differ) => {
      await migrate();
      await q(sql, params);
      const c = await run();
      expect(c.r).toEqual({ ok: true, missing: 0 });
      expect(c.log).toContain(`, ${differ} that differ;`);
      expect(c.log).toMatch(/are expected\)\n\nGO — every user has a user_secrets row\.$/);
    });

    test('a row with no user is counted, as information', async () => {
      await migrate();
      await q('INSERT INTO user_secrets (user) VALUES (55)');
      const c = await run();
      expect([c.r.ok, /; 1 row\(s\) with no user/.test(c.log)]).toEqual([true, true]);
    });

    test('--apply refuses: not one statement is sent', async () => {
      await migrate();
      await q("UPDATE users SET password_hash = 'not-a-real-hash-old' WHERE user = 6");
      const before = await everything();
      const c = await run({ apply: true });
      expect([c.r.ok, c.sent]).toEqual([false, []]);
      expect(c.log).toMatch(/^NO-GO — --apply is retired, nothing written/);
      expect(await everything()).toEqual(before);
    });

    test('another shape stops it; so does no table, and a users table the credentials have left', async () => {
      await expect(run()).rejects.toThrow(/user_secrets is not there/);
      await q('CREATE TABLE user_secrets (user tinyint NOT NULL PRIMARY KEY, password_hash varchar(255))');
      await expect(run()).rejects.toThrow(/other columns/);
      await q('DROP TABLE user_secrets');
      await q(script.DDL.replace('COLLATE utf8mb4_bin', 'COLLATE utf8mb4_general_ci'));
      await expect(run()).rejects.toThrow(/reset_token has the wrong shape/);
      await q('DROP TABLE user_secrets');
      await migrate();
      await q('ALTER TABLE users DROP COLUMN password_hash');
      await expect(run()).rejects.toThrow(/users\.password_hash is not there/);
    });

    test('it prints counts, never a hash, a token or a name', async () => {
      await migrate();
      await q('UPDATE users SET password_hash = ? WHERE user = 6', [HASH(66)]);
      const c = await run();
      expect(c.log).toMatch(/1 that differ/);
      expect(c.log).not.toMatch(/not-a-real-hash|AnOutstandingLink|\.person/);
    });
  });

  describe.each([
    ['users still has the three columns, and they hold other values', true],
    ['users no longer has the three columns', false],
  ])('the app, through its real routes: %s', (_state, legacy) => {
    const bcrypt = require('bcrypt');
    const jwt = require('jsonwebtoken');
    const express = require('express');
    const PW = 'correct horse';
    const OTHER = 'a password users still holds';
    const OTHER_LINK = 'TheLinkUsersStillHolds';
    let server; let base; let mail; let env; let elevation; let realHash; let otherHash; let seeded;

    /** One person's credentials — and nobody's old columns in users have moved: a new person's are empty. */
    const cred = async (id) => {
      if (legacy) {
        const now = await q(`SELECT ${COLS} FROM users ORDER BY user`);
        expect(now.slice(0, seeded.length)).toEqual(seeded);
        for (const r of now.slice(seeded.length)) expect(r).toEqual({ user: r.user, password_hash: null, reset_token: null, reset_expires: null });
      }
      return (await q(`SELECT ${COLS} FROM user_secrets WHERE user = ?`, [id]))[0];
    };

    beforeAll(() => { realHash = bcrypt.hashSync(PW, 4); otherHash = bcrypt.hashSync(OTHER, 4); });
    beforeEach(async () => {
      const s = schemaFor(OTHERS);
      for (const sql of [...s.creates, ...s.alters]) await q(sql);
      for (const { sql } of MCP.plan()) await q(sql);
      await q(script.DDL);
      await q('INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) VALUES (6, ?, NULL, NULL), (7, ?, ?, NOW() + INTERVAL 30 MINUTE), (8, NULL, NULL, NULL)', [realHash, realHash, LINK]);
      if (legacy) await q('UPDATE users SET password_hash = ?, reset_token = ?, reset_expires = NOW() + INTERVAL 30 MINUTE', [otherHash, OTHER_LINK]);
      else await withoutLegacyColumns(q);
      seeded = legacy ? await q(`SELECT ${COLS} FROM users ORDER BY user`) : [];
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
      for (const r of ['auth.login', 'admin.elevate', 'auth.password', 'auth.recovery', 'auth.profile', 'admin.users']) app.use(require('../routes/' + r));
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
      const asked = await cred(8);
      expect(asked.reset_token).toMatch(/^[A-Za-z0-9]{22}$/);
      expect(asked.reset_expires.getTime()).toBeGreaterThan(Date.now() + 55 * 60e3);
      expect(asked.password_hash).toBe(null);
      expect(mail).toHaveBeenCalled();
      expect((await call('POST', '/auth/reset-password', { token: asked.reset_token, new_password: 'a new password' })).status).toBe(200);
      const done = await cred(8);
      expect(done).toMatchObject(CLEARED);
      expect(await bcrypt.compare('a new password', done.password_hash)).toBe(true);
    });

    test('one\'s own password changed', async () => {
      expect((await call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7)).status).toBe(200);
      const row = await cred(7);
      expect(row).toMatchObject(CLEARED);
      expect(await bcrypt.compare('another one', row.password_hash)).toBe(true);
    });

    test('an admin sets a password', async () => {
      expect((await call('POST', '/api/admin/users/7/set-password', { password: 'set by an admin' }, 6)).status).toBe(200);
      const row = await cred(7);
      expect(row).toMatchObject(CLEARED);
      expect(await bcrypt.compare('set by an admin', row.password_hash)).toBe(true);
    });

    test('an admin disables an account: by the button, and by the Edit form', async () => {
      expect((await call('POST', '/api/admin/users/7/disable', {}, 6)).status).toBe(200);
      expect(await cred(7)).toEqual({ user: 7, password_hash: null, ...CLEARED });
      await call('POST', '/api/admin/users/8/set-password', { password: 'set by an admin' }, 6);
      expect((await cred(8)).password_hash).not.toBe(null);
      expect((await call('PATCH', '/api/admin/users/8', { user_auth: 'disabled' }, 6)).status).toBe(200);
      expect(await cred(8)).toEqual({ user: 8, password_hash: null, ...CLEARED });
    });

    test('a staff address changed — by an admin, or by the person — clears the link', async () => {
      expect((await call('PATCH', '/api/admin/users/7', { email: 'moved@firm.example.test' }, 6)).status).toBe(200);
      expect(await cred(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
      await call('POST', '/auth/forgot-password', { identifier: 'staff.person' });
      expect((await cred(7)).reset_token).not.toBe(null);
      expect((await profile({ email: 'again@firm.example.test', current_password: PW })).status).toBe(200);
      expect(await cred(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
    });

    test('the recovery address removed, and a new one confirmed: the link is cleared', async () => {
      expect((await call('POST', '/api/auth/recovery-email', { recovery_email: '', current_password: PW }, 7)).status).toBe(200);
      expect(await cred(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
      await call('POST', '/api/auth/recovery-email', { recovery_email: 'new@home.example.test', current_password: PW }, 7);
      await call('POST', '/auth/forgot-password', { identifier: 'staff.person' });
      expect((await cred(7)).reset_token).not.toBe(null);
      const code = /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(mail.mock.calls.filter((c) => /^Confirm your/.test(c[1].subject)).pop()[1].text)[1];
      expect((await call('POST', '/api/auth/recovery-email/confirm', { code }, 7)).status).toBe(200);
      expect(await cred(7)).toEqual({ user: 7, password_hash: realHash, ...CLEARED });
    });

    test('a user created, with a password and without: each has a row', async () => {
      const make = (username, extra) => call('POST', '/api/admin/users', { username, user_fname: 'New', user_lname: 'Person', user_initials: 'NP', email: `${username}@firm.example.test`, ...extra }, 6);
      const a = await make('first.new', { password: 'a first password' });
      expect(a.status).toBe(200);
      const row = await cred(a.json.user);
      expect(await bcrypt.compare('a first password', row.password_hash)).toBe(true);
      const b = await make('second.new');
      expect(await cred(b.json.user)).toEqual({ user: b.json.user, password_hash: null, ...CLEARED });
      expect(b.json.user).toBeGreaterThan(8);
    });

    // ── the readers ──
    test('sign-in and step-up check the password in user_secrets', async () => {
      const login = async (username, password) => (await call('POST', '/login', { username, password })).status;
      expect([await login('staff.person', PW), await login('staff.person', OTHER), await login('idle.person', OTHER), await login('nobody', PW)]).toEqual([200, 401, 403, 401]);
      const up = async (password) => (await call('POST', '/admin/elevate', { password }, 6)).status;
      expect([await up(PW), await up(OTHER)]).toEqual([200, 401]);
    });

    test('a person with no user_secrets row cannot sign in: "not enabled"', async () => {
      await q('DELETE FROM user_secrets WHERE user = 7');
      expect((await call('POST', '/login', { username: 'staff.person', password: PW })).status).toBe(403);
      expect((await call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7)).status).toBe(400);
    });

    test('a sign-in carries the password_version of the hash it was checked against', async () => {
      await call('POST', '/api/admin/users/7/set-password', { password: 'set by an admin' }, 6);
      const r = await call('POST', '/login', { username: 'staff.person', password: 'set by an admin' });
      expect(jwt.decode(r.json.token).pwv).toBe(1);
    });

    test('an emailed link is looked up in user_secrets: another opens nothing', async () => {
      expect((await call('POST', '/auth/reset-password', { token: OTHER_LINK, new_password: 'another one' })).status).toBe(400);
      expect((await call('POST', '/auth/reset-password', { token: LINK.toLowerCase(), new_password: 'another one' })).status).toBe(400);
      expect((await call('POST', '/auth/reset-password', { token: LINK, new_password: 'another one' })).status).toBe(200);
      expect((await call('POST', '/login', { username: 'staff.person', password: 'another one' })).status).toBe(200);
    });

    test('an expired link is dead', async () => {
      await q('UPDATE user_secrets SET reset_expires = NOW() - INTERVAL 1 MINUTE WHERE user = 7');
      expect((await call('POST', '/auth/reset-password', { token: LINK, new_password: 'another one' })).status).toBe(400);
    });

    test('"your current password" is the one in user_secrets: change, profile, recovery address, archive purge', async () => {
      const archive = require('../services/commsArchiveAdmin');
      const who = (userId) => ({ userId, type: 'jwt', sub: userId });
      const purge = async (id, pw) => archive.verifyOwnPassword(pool, who(id), pw);
      expect([await purge(7, PW), await purge(7, OTHER), await purge(8, OTHER)]).toEqual(['ok', 'bad_password', 'no_password']);
      const refused = [
        call('POST', '/api/auth/change-password', { current_password: OTHER, new_password: 'another one' }, 7),
        profile({ email: 'again@firm.example.test', current_password: OTHER }),
        call('POST', '/api/auth/recovery-email', { recovery_email: '', current_password: OTHER }, 7),
      ];
      for (const r of refused) expect((await r).status).toBe(403);
      expect((await call('POST', '/api/auth/recovery-email', { recovery_email: '', current_password: PW }, 7)).status).toBe(200);
      expect((await call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7)).status).toBe(200);
      expect(await bcrypt.compare('another one', (await q('SELECT password_hash FROM user_secrets WHERE user = 7'))[0].password_hash)).toBe(true);
    });

    test('the admin list\'s flags, and the links kept out of stored mail, are user_secrets\'', async () => {
      const list = async () => {
        const r = await fetch(`${base}/api/admin/users`, { signal: AbortSignal.timeout(8000), headers: { authorization: 'Bearer ' + jwt.sign({ sub: 6, username: 'u6', user_type: 1, user_auth: 'authorized', roles: ['it', 'su'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' }), 'x-su-elevation': elevation } });
        const text = await r.text();
        expect(text).not.toMatch(/password_hash|reset_token|\$2[ab]\$|AnOutstandingLink|StillHolds/);
        return JSON.parse(text).users.map((u) => [u.user, u.has_password, u.has_hash, u.reset_pending]);
      };
      expect(await list()).toEqual([[6, true, true, false], [7, true, true, true], [8, false, false, false]]);
      expect(await require('../lib/accountMailScrub').liveResetTokens(pool)).toEqual([LINK]);
      await q('DELETE FROM user_secrets WHERE user = 7');
      expect(await list()).toEqual([[6, true, true, false], [7, false, false, false], [8, false, false, false]]);
    });

    test('a profile save answers without a credential', async () => {
      const r = await profile({ user_fname: 'Stef' });
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.json)).not.toMatch(/password_hash|password_version|reset_token|reset_expires|\$2[ab]\$|AnOutstandingLink/);
    });

    test('a body naming the three columns changes nothing', async () => {
      const before = await cred(7);
      const extra = { password_hash: 'not-a-real-hash-x', reset_token: 'SomeOtherLink000000001', reset_expires: '2030-01-01', password_version: 9 };
      await profile({ user_fname: 'Stef', ...extra });
      await call('PATCH', '/api/admin/users/7', { user_fname: 'Steve', ...extra }, 6);
      expect(await cred(7)).toEqual(before);
      expect((await q('SELECT password_version AS v FROM users WHERE user = 7'))[0].v).toBe(0);
    });

    test('signing in and asking for a reset send as many statements for a name nobody has as before: one each', async () => {
      const count = async (fn) => { const spy = jest.spyOn(pool, 'query'); try { await fn(); return spy.mock.calls.length; } finally { spy.mockRestore(); } };
      expect(await count(() => call('POST', '/login', { username: 'staff.person', password: 'wrong' }))).toBe(1);
      expect(await count(() => call('POST', '/login', { username: 'nobody', password: 'wrong' }))).toBe(1);
      expect(await count(() => call('POST', '/auth/forgot-password', { identifier: 'nobody' }))).toBe(1);
      expect(await count(() => call('POST', '/auth/reset-password', { token: 'NobodyHasThisLink00001', new_password: 'another one' }))).toBe(1);
    });

    // ── a person in users with no user_secrets row ──
    const rowsOf = async (id) => (await q('SELECT COUNT(*) AS n FROM user_secrets WHERE user = ?', [id]))[0].n;

    test('no user_secrets row, a reset asked for: no link, the usual answer, no row made, one line in the log', async () => {
      const nobody = await call('POST', '/auth/forgot-password', { identifier: 'nobody' });
      await q('DELETE FROM user_secrets WHERE user = 7');
      console.error.mockClear();
      expect(await call('POST', '/auth/forgot-password', { identifier: 'staff.person' })).toEqual(nobody);
      expect(mail).not.toHaveBeenCalled();
      expect([await cred(7), await rowsOf(7)]).toEqual([undefined, 0]);
      const lines = console.error.mock.calls.map((c) => c.join(' ')).filter((l) => /userSecrets/.test(l));
      expect(lines).toEqual(['[userSecrets] user 7 has no user_secrets row: no reset link was issued']);
    });

    test('no user_secrets row, an address changed by an admin: saved, and no row is made', async () => {
      await q('DELETE FROM user_secrets WHERE user = 7');
      expect((await call('PATCH', '/api/admin/users/7', { email: 'moved@firm.example.test' }, 6)).status).toBe(200);
      expect([await cred(7), await rowsOf(7)]).toEqual([undefined, 0]);
    });

    // ── races ──
    const version = async (id) => (await q('SELECT password_version AS v FROM users WHERE user = ?', [id]))[0].v;

    test('one link used twice at once: exactly one wins, and its password is the one in place', async () => {
      const pws = ['first password', 'second password', 'third password'];
      const rs = await Promise.all(pws.map((new_password) => call('POST', '/auth/reset-password', { token: LINK, new_password })));
      expect(rs.map((r) => r.status).sort()).toEqual([200, 400, 400]);
      const row = await cred(7);
      expect(row).toMatchObject(CLEARED);
      expect(await bcrypt.compare(pws[rs.findIndex((r) => r.status === 200)], row.password_hash)).toBe(true);
      expect(await version(7)).toBe(1);
    });

    test('the same current password used for two changes at once: exactly one wins', async () => {
      const pws = ['first password', 'second password'];
      const rs = await Promise.all(pws.map((new_password) => call('POST', '/api/auth/change-password', { current_password: PW, new_password }, 7)));
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await bcrypt.compare(pws[rs.findIndex((r) => r.status === 200)], (await cred(7)).password_hash)).toBe(true);
      expect(await version(7)).toBe(1);
    });

    test('password_version moves with a password and a closed account, not with a link', async () => {
      await call('POST', '/auth/forgot-password', { identifier: 'staff.person' });
      expect(await version(7)).toBe(0);
      await call('POST', '/api/admin/users/7/set-password', { password: 'set by an admin' }, 6);
      expect(await version(7)).toBe(1);
      await call('POST', '/api/admin/users/7/disable', {}, 6);
      expect(await version(7)).toBe(2);
    });

    test('a person with no row gets one from a new password', async () => {
      await q('DELETE FROM user_secrets WHERE user = 7');
      expect((await call('POST', '/api/admin/users/7/set-password', { password: 'set by an admin' }, 6)).status).toBe(200);
      expect((await cred(7)).password_hash).not.toBe(null);
    });

    test('an edit that touches none of the three leaves them alone', async () => {
      const before = await cred(7);
      expect((await profile({ user_fname: 'Stef' })).status).toBe(200);
      expect((await call('PATCH', '/api/admin/users/7', { user_fname: 'Steve' }, 6)).status).toBe(200);
      expect(await cred(7)).toEqual(before);
    });

    const all = async () => [await q('SELECT * FROM users ORDER BY user'), await q('SELECT * FROM user_secrets ORDER BY user')];
    /** While fn runs, these writes of `table` fail in the engine. */
    const failing = async (events, table, fn) => {
      for (const e of events) await q(`CREATE TRIGGER us_fail_${e} BEFORE ${e} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cannot be written'`);
      try { await fn(); } finally { for (const e of events) await q(`DROP TRIGGER us_fail_${e}`); }
    };

    test('user_secrets cannot be written: every writer fails, and leaves both tables exactly as they were', async () => {
      await call('POST', '/api/auth/recovery-email', { recovery_email: 'new@home.example.test', current_password: PW }, 7);
      const code = /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(mail.mock.calls.filter((c) => /^Confirm your/.test(c[1].subject)).pop()[1].text)[1];
      const before = await all();
      await failing(['INSERT', 'UPDATE'], 'user_secrets', async () => {
        const fails = async (r) => { expect((await r).status).toBe(500); expect(await all()).toEqual(before); };
        await fails(call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7));
        await fails(call('POST', '/auth/reset-password', { token: LINK, new_password: 'another one' }));
        await fails(call('POST', '/api/admin/users/7/set-password', { password: 'another one' }, 6));
        await fails(call('POST', '/api/admin/users', { username: 'x.new', user_fname: 'X', user_lname: 'New', user_initials: 'XN' }, 6));   // nobody half-created
        await fails(call('PATCH', '/api/admin/users/7', { email: 'moved@firm.example.test' }, 6));
        await fails(call('PATCH', '/api/admin/users/7', { user_auth: 'disabled' }, 6));
        await fails(call('POST', '/api/admin/users/8/disable', {}, 6));
        await fails(profile({ email: 'again@firm.example.test', current_password: PW }));
        await fails(call('POST', '/api/auth/recovery-email', { recovery_email: '', current_password: PW }, 7));
        await fails(call('POST', '/api/auth/recovery-email/confirm', { code }, 7));
        mail.mockClear();
        expect((await call('POST', '/auth/forgot-password', { identifier: 'staff.person' })).status).toBe(200);   // its answer never says
        expect(mail).not.toHaveBeenCalled();                                                       // but no link is mailed, and the failure is logged
        expect(console.error.mock.calls.some((c) => /forgot-password error/.test(String(c[0])))).toBe(true);
        expect(await all()).toEqual(before);
      });
    });

    test('password_version cannot be written: the new password is undone with it', async () => {
      const before = await all();
      await failing(['UPDATE'], 'users', async () => {
        expect((await call('POST', '/api/admin/users/7/set-password', { password: 'another one' }, 6)).status).toBe(500);
        expect((await call('POST', '/auth/reset-password', { token: LINK, new_password: 'another one' })).status).toBe(500);
        expect((await call('POST', '/api/auth/change-password', { current_password: PW, new_password: 'another one' }, 7)).status).toBe(500);
      });
      expect(await all()).toEqual(before);
    });

    test('a create that failed can be tried again: the same username is not "already there"', async () => {
      const make = () => call('POST', '/api/admin/users', { username: 'x.new', user_fname: 'X', user_lname: 'New', user_initials: 'XN', password: 'a first password' }, 6);
      await failing(['INSERT', 'UPDATE'], 'user_secrets', async () => { expect((await make()).status).toBe(500); });
      const again = await make();
      expect(again.status).toBe(200);
      expect((await cred(again.json.user)).password_hash).not.toBe(null);
    });
  });
});
