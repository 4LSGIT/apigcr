// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds users, user_secrets, user_recovery_pending and
// jwt_api_audit_log).
//
// Two things on a real MySQL 8.4:
//   1. scripts/userRecoveryPendingCreate.js — CHECK, --apply, the rerun, a
//      table of another shape, and the record in ref/migrations.
//   2. routes/auth.recovery.js against the table it created: the statements a
//      mocked database cannot judge — the hour on MySQL's clock, the try
//      counted in one statement, the replace-on-ask, one use under a race,
//      and a code that is not text never reaching a statement.
//
// The real router behind the real staff gate, on a real pool. Stubbed, and
// only these: the mail sender (the code is read from what it was handed), the
// audit writer, and the "is this firm mail" question (its tables are not this
// twin's subject; tests/authRecovery.test.js holds it). Every name and
// address is made up (example.test).
const fs = require('fs');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[userRecoveryPending.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

suite('user_recovery_pending — real engine', () => {
  jest.setTimeout(30000);
  const script = require('../scripts/userRecoveryPendingCreate');
  let pool;
  const quiet = () => {};
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const tableThere = async () => (await q('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [script.TABLE]))[0].n > 0;

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 4 });
    pool.on('connection', (c) => c.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'"));   // production's relaxed mode
  });
  afterAll(async () => { if (pool) await pool.end(); });

  beforeEach(async () => {
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [script.TABLE, 'users', 'user_secrets', 'jwt_api_audit_log']) await q(`DROP TABLE IF EXISTS ${t}`);
    await q(ddlOf('users'));
    await q(require('../scripts/userSecretsCreate').DDL);      // removing or confirming an address clears the reset link in both
    await q(ddlOf('jwt_api_audit_log'));
  });

  describe('the migration script', () => {
    let conn;
    beforeEach(async () => { conn = await pool.getConnection(); });
    afterEach(() => conn.release());

    test('CHECK writes nothing and says GO; --apply creates the table, empty, under the short lock wait; a rerun does nothing', async () => {
      let log = [];
      await expect(script.run(conn, { apply: false, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
      expect(await tableThere()).toBe(false);
      expect(log.join('\n')).toMatch(/to create[\s\S]*GO — CHECK passed, nothing written/);
      log = [];
      await script.run(conn, { apply: true, log: (l) => log.push(l) });
      expect(log.join('\n')).toMatch(/✓ created user_recovery_pending[\s\S]*GO — table live and empty/);
      const cols = await q(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [script.TABLE]);
      expect(cols.map((c) => [c.name, c.type, c.nullable])).toEqual(Object.entries(script.SHAPE).map(([n, [t, nul]]) => [n, t, nul]));
      expect(cols.filter((c) => c.k === 'PRI').map((c) => c.name)).toEqual(['user']);
      const [[s]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS t');
      expect(Number(s.t)).toBe(5);
      log = [];
      await expect(script.run(conn, { apply: true, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
      expect(log.join('\n')).toMatch(/already there, shape verified[\s\S]*GO — nothing left to do/);
    });

    test('a table of that name with another shape is a NO-GO, never silently accepted; so is a database without users as the script knows it', async () => {
      await q(`CREATE TABLE ${script.TABLE} (user tinyint NOT NULL PRIMARY KEY, address varchar(50) NOT NULL)`);
      await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/other columns/);
      await q(`DROP TABLE ${script.TABLE}`);
      await q(script.DDL.replace('address varchar(254)', 'address varchar(50)'));
      await expect(script.run(conn, { apply: false, log: quiet })).rejects.toThrow(/wrong shape/);
      await q(`DROP TABLE ${script.TABLE}`);
      await q('ALTER TABLE users DROP COLUMN recovery_email');
      await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/not the expected database/);
      expect(await tableThere()).toBe(false);
    });

    test('the record in ref/migrations holds what ran', () => {
      const rec = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-24_user_recovery_pending.sql'), 'utf8');
      expect(rec).toContain(script.DDL + ';');
    });
  });

  describe('the route on the real table', () => {
    const bcrypt = require('bcrypt');
    const jwt = require('jsonwebtoken');
    const express = require('express');
    const PW = 'correct horse';
    const HOME = 'staff.person@home.example.test';
    let server; let base; let mail; let env; let hold;

    beforeEach(async () => {
      const conn = await pool.getConnection();
      try { await script.run(conn, { apply: true, log: quiet }); } finally { conn.release(); }
      const hash = bcrypt.hashSync(PW, 4);
      await q(`INSERT INTO users (user, username, user_auth, roles, email) VALUES
        (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test'),
        (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test')`);
      await q("INSERT INTO user_secrets (user, password_hash, reset_token) VALUES (6, ?, NULL), (7, ?, 'a-link-already-mailed')", [hash, hash]);
      env = { JWT_SECRET: process.env.JWT_SECRET, JWT_VERSION: process.env.JWT_VERSION };
      process.env.JWT_SECRET = 'recovery-pending-twin-secret';
      process.env.JWT_VERSION = '1';
      jest.resetModules();
      const firmConfig = require('../lib/firmConfig');
      const realCfg = firmConfig.cfg;
      jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => ({ email_automations: 'robot@mail.example.test', email_it: 'it.desk@mail.example.test' }[k] ?? realCfg(k)));
      mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
      jest.spyOn(require('../lib/auth.superuser'), 'auditAdminAction').mockResolvedValue();
      jest.spyOn(require('../lib/resetAddress'), 'landsInside').mockResolvedValue(false);
      for (const m of ['error', 'warn', 'log']) jest.spyOn(console, m).mockImplementation(() => {});
      const app = express();
      app.use(express.json());
      // The route's database: the pool, with one seam — `hold(sql)` may return a promise the statement waits on first.
      hold = null;
      const seam = (on) => async (sql, params) => { const wait = hold && hold(String(sql)); if (wait) await wait; return on.query(sql, params); };
      const routeDb = {
        query: seam(pool),
        getConnection: async () => {                          // the write's transaction goes through the same seam
          const c = await pool.getConnection();
          return { query: seam(c), beginTransaction: () => c.beginTransaction(), commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(), destroy: () => c.destroy() };
        },
      };
      app.use((req, _res, next) => { req.db = routeDb; next(); });
      app.use(require('../routes/auth.recovery'));
      app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
      await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
      base = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise((r) => server.close(r));
    });

    const login = (sub) => jwt.sign({ sub, username: sub === 6 ? 'root.person' : 'staff.person', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    async function call(method, p, body, sub = 7) {
      const r = await fetch(base + p, { method, signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + login(sub) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    }
    const ask = (address = HOME, sub = 7) => call('POST', '/api/auth/recovery-email', { recovery_email: address, current_password: PW }, sub);
    const confirm = (code, sub = 7) => call('POST', '/api/auth/recovery-email/confirm', { code }, sub);
    const show = (sub = 7) => call('GET', '/api/auth/recovery-email', undefined, sub);
    const lastCode = () => { const m = mail.mock.calls.filter((c) => /^Confirm your/.test(c[1].subject)).pop(); return /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(m[1].text)[1]; };
    const rows = () => q('SELECT user, address, code_hash, tries, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), expires_at) AS secs_left FROM user_recovery_pending ORDER BY user');
    const userRow = async (id = 7) => (await q('SELECT u.recovery_email, s.reset_token FROM users u JOIN user_secrets s ON s.user = u.user WHERE u.user = ?', [id]))[0];

    test('asked for: one row, an hour on MySQL\'s clock, no try yet — and users is untouched; asking again replaces it', async () => {
      const r = await ask();
      expect([r.status, r.json.sent, r.json.recovery_email, r.json.pending.address]).toEqual([200, true, null, HOME]);
      let all = await rows();
      expect(all.map((x) => [x.user, x.address, x.tries])).toEqual([[7, HOME, 0]]);
      expect(all[0].secs_left).toBeGreaterThan(3590);
      expect(all[0].secs_left).toBeLessThanOrEqual(3600);
      expect(all[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(await userRow()).toEqual({ recovery_email: null, reset_token: 'a-link-already-mailed' });
      const first = all[0].code_hash;
      await confirm('ABCD-EFGH-JKMN');                     // one wrong try, so the replace has something to reset
      await q('UPDATE user_recovery_pending SET expires_at = UTC_TIMESTAMP() + INTERVAL 5 SECOND WHERE user = 7');   // …and nearly out of time
      await ask('second@home.example.test');
      all = await rows();
      expect(all.map((x) => [x.user, x.address, x.tries])).toEqual([[7, 'second@home.example.test', 0]]);
      expect(all[0].code_hash).not.toBe(first);
      expect(all[0].secs_left).toBeGreaterThan(3590);       // a fresh hour
      expect((await show()).json.pending.address).toBe('second@home.example.test');
    });

    test('the right code: the address is written, the old reset link dies, the row is gone; a second use finds nothing', async () => {
      await ask();
      const code = lastCode();
      const r = await confirm(code);
      expect([r.status, r.json.changed, r.json.recovery_email, r.json.pending]).toEqual([200, true, HOME, null]);
      expect(await userRow()).toEqual({ recovery_email: HOME, reset_token: null });
      expect(await rows()).toEqual([]);
      const again = await confirm(code);
      expect([again.status, again.json.code]).toEqual([400, 'no_request']);
    });

    test('each wrong code is counted in the row; at five the request is dead for the right code too, and reads as none', async () => {
      await ask();
      const code = lastCode();
      const wrong = (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
      for (let i = 1; i <= 5; i++) {
        const r = await confirm(wrong);
        expect([i, r.status, r.json.code]).toEqual([i, 403, 'bad_code']);
        expect((await rows())[0].tries).toBe(i);
      }
      const r = await confirm(code);
      expect([r.status, r.json.code]).toEqual([400, 'no_request']);
      expect(await rows()).toEqual([]);                     // dead: deleted, not kept (and never counted past the limit)
      expect((await show()).json.pending).toBeNull();
      expect((await userRow()).recovery_email).toBeNull();
    });

    test('a second past the hour, by MySQL\'s clock, the code is dead and the request reads as none', async () => {
      await ask();
      const code = lastCode();
      await q('UPDATE user_recovery_pending SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE user = 7');
      const r = await confirm(code);
      expect([r.status, r.json.code]).toEqual([400, 'no_request']);
      expect((await show()).json.pending).toBeNull();
      expect(await rows()).toEqual([]);                     // expired: deleted when found
      expect((await userRow()).recovery_email).toBeNull();
      // five seconds left: alive
      await ask();
      await q('UPDATE user_recovery_pending SET expires_at = UTC_TIMESTAMP() + INTERVAL 5 SECOND WHERE user = 7');
      expect((await confirm(lastCode())).status).toBe(200);
    });

    test('a code that is not text never reaches a statement: [0] against the hash column would compare as a number', async () => {
      await ask();
      for (const code of [[0], 0, { a: 1 }, null, true, ['ABCDEFGHJKMN']]) {
        const r = await confirm(code);
        expect([JSON.stringify(code), r.status, r.json.code]).toEqual([JSON.stringify(code), 400, 'bad_code']);
      }
      expect((await rows()).map((x) => x.tries)).toEqual([0]);
      expect((await userRow()).recovery_email).toBeNull();
    });

    test('one person\'s code is nothing to another\'s request', async () => {
      await ask(HOME, 7);
      const seven = lastCode();
      await ask('root.person@home.example.test', 6);
      const r = await confirm(seven, 6);
      expect([r.status, r.json.code]).toEqual([403, 'bad_code']);
      expect((await rows()).map((x) => [x.user, x.tries])).toEqual([[6, 1], [7, 0]]);
      expect((await userRow(6)).recovery_email).toBeNull();
    });

    test('the write fails: the request is still there, untouched, and the same code works on the next try', async () => {
      await ask();
      const code = lastCode();
      const asked = (await rows())[0];
      let failed = 0;
      hold = (sql) => {
        if (failed || !sql.startsWith('UPDATE users SET recovery_email')) return null;
        failed++;
        return Promise.reject(new Error('db down'));
      };
      expect((await confirm(code)).status).toBe(500);
      expect(failed).toBe(1);
      expect((await rows()).map((x) => [x.user, x.address, x.code_hash])).toEqual([[7, HOME, asked.code_hash]]);
      expect(await userRow()).toEqual({ recovery_email: null, reset_token: 'a-link-already-mailed' });
      const again = await confirm(code);
      expect([again.status, again.json.recovery_email]).toEqual([200, HOME]);
      expect(await rows()).toEqual([]);
    });

    test('the same code entered twice at once takes effect once', async () => {
      await ask();
      const code = lastCode();
      // Both requests are held at the statement that consumes the request until BOTH have got there (each has then
      // counted its try, read the row and matched the code) — the interleaving a real race takes. The wait is bounded.
      let arrived = 0; let open;
      const bothThere = new Promise((r) => { open = r; });
      hold = (sql) => {
        if (!sql.startsWith('DELETE FROM user_recovery_pending WHERE user = ? AND code_hash = ?')) return null;
        if (++arrived === 2) open();
        return Promise.race([bothThere, new Promise((r) => setTimeout(r, 3000))]);
      };
      const both = await Promise.all([confirm(code), confirm(code)]);
      expect(arrived).toBe(2);
      expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(both.map((r) => r.json.code).filter(Boolean)).toEqual(['no_request']);
      expect(await userRow()).toEqual({ recovery_email: HOME, reset_token: null });
      expect(await rows()).toEqual([]);
    });

    test('a sign-in from before the last password change confirms nothing: the version is read from the real row', async () => {
      await ask();
      const code = lastCode();
      await q('UPDATE users SET password_version = password_version + 1 WHERE user = 7');
      const r = await confirm(code);                       // this login carries no version: 0
      expect([r.status, r.json.code]).toEqual([403, 'sign_in_again']);
      expect([await rows(), (await userRow()).recovery_email]).toEqual([[], null]);
    });

    test('whenever anyone asks, requests dead for a day go — and only those', async () => {
      await q(`INSERT INTO user_recovery_pending (user, address, code_hash, tries, expires_at) VALUES
        (6, 'old@home.example.test', REPEAT('a', 64), 0, UTC_TIMESTAMP() - INTERVAL 25 HOUR)`);
      await ask();
      expect((await rows()).map((x) => x.user)).toEqual([7]);
      await q(`INSERT INTO user_recovery_pending (user, address, code_hash, tries, expires_at) VALUES
        (6, 'recent@home.example.test', REPEAT('a', 64), 0, UTC_TIMESTAMP() - INTERVAL 23 HOUR)`);
      await ask('second@home.example.test');
      expect((await rows()).map((x) => x.user)).toEqual([6, 7]);
    });

    test('removing the address, or asking for the one in force, deletes a request in waiting', async () => {
      await q("UPDATE users SET recovery_email = 'old@home.example.test' WHERE user = 7");
      await ask();
      expect(await rows()).toHaveLength(1);
      const same = await ask('old@home.example.test');
      expect([same.json.changed, same.json.pending]).toEqual([false, null]);
      expect(await rows()).toEqual([]);
      await ask();
      const gone = await ask('');
      expect([gone.json.changed, gone.json.recovery_email]).toEqual([true, null]);
      expect(await rows()).toEqual([]);
      expect((await userRow()).recovery_email).toBeNull();
    });
  });
});
