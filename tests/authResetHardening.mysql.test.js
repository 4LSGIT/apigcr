// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds users). The REAL routes/auth.password.js over a REAL
// mysql2 connection to a real MySQL 8.4.
//
// What only a real engine shows (2026-12-23): mysql2 writes the parameter
// `[0]` as the bare number 0, and MySQL compares the string column
// `reset_token` to it numerically — every token not starting with a digit
// 1–9 equals 0. The first test proves the engine still behaves that way (so
// the guard is still needed); the rest prove the route no longer lets a
// non-text token, or anything not shaped like a token, near the statement.
//
// Since MCP OAuth P1a-4 a new password ends the account's AI-app connections
// in a transaction, so the routes get a POOL (as in production) and this twin
// builds the six mcp_* tables and admin_audit_log too — and user_secrets, which
// every one of these writes also keeps (tests/userSecrets.mysql.test.js).
//
// users is built from ref/database.sql as it stands. Every name, address and
// token is made up; tokens are minted at run time.
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const mysql = require('mysql2/promise');
const { generateToken } = require('../lib/token');

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[authResetHardening.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

function usersDdl() {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `users`'));
  if (start < 0) throw new Error('users missing from ref/database.sql');
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('the reset route on a real engine', () => {
  let conn; let pool; let server; let base; let tokenA; let tokenD;
  const MCP = require('../scripts/mcpOauthP1a1Migrate');
  const hashOf = async (u) => (await conn.query('SELECT password_hash AS h FROM user_secrets WHERE user = ?', [u]))[0][0].h;

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");   // production's relaxed mode
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 3 });
    pool.on('connection', (c) => c.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION', innodb_lock_wait_timeout = 10"));
    for (const t of [...MCP.TABLES.slice().reverse(), 'admin_audit_log']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const { sql } of MCP.plan()) await conn.query(sql);
    const audit = require('./helpers/commsArchiveSchema').schemaFor(['admin_audit_log']);
    for (const sql of [...audit.creates, ...audit.alters]) await conn.query(sql);
  });
  afterAll(async () => {
    if (conn) {
      for (const t of [...MCP.TABLES.slice().reverse(), 'admin_audit_log']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
      await conn.end();
    }
    if (pool) await pool.end();
  });

  beforeEach(async () => {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query('DROP TABLE IF EXISTS users, user_secrets');
    await conn.query(usersDdl());
    await conn.query(require('../scripts/userSecretsCreate').DDL);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    // one token that starts with a letter (numerically 0), one that starts with a digit 1–9
    do { tokenA = generateToken(); } while (!/^[A-Za-z]/.test(tokenA));
    do { tokenD = generateToken(); } while (!/^[1-9]/.test(tokenD));
    await conn.query(
      `INSERT INTO users (user, username, user_auth, roles, email) VALUES
         (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test'),
         (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test'),
         (8, 'idle.person', 'authorized', 'staff', 'idle.person@firm.example.test')`);
    await conn.query(
      `INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) VALUES
         (6, 'old-hash-6', ?, NOW() + INTERVAL 30 MINUTE), (7, 'old-hash-7', ?, NOW() + INTERVAL 30 MINUTE), (8, 'old-hash-8', NULL, NULL)`, [tokenA, tokenD]);
    jest.resetModules();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/auth.password'));
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    for (const t of ['mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'admin_audit_log']) await conn.query(`DELETE FROM ${t}`);
  });
  afterEach(async () => { await new Promise((r) => server.close(r)); });

  const reset = async (token, new_password = 'a new password') => {
    const r = await fetch(base + '/auth/reset-password', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, new_password }) });
    return r.status;
  };

  test('THE ENGINE: the route\'s statement, handed [0], matches a token it was never given — this is why the route must refuse it', async () => {
    const [rows] = await conn.query('SELECT u.user, u.username FROM user_secrets s JOIN users u ON u.user = s.user WHERE s.reset_token = ? AND s.reset_expires > NOW() AND (u.user_type <> 2) LIMIT 1', [[0]]);
    expect(rows).toEqual([{ user: 6, username: 'root.person' }]);
    const digit = Number(tokenD[0]);
    const [byDigit] = await conn.query('SELECT user FROM user_secrets WHERE reset_token = ? AND reset_expires > NOW()', [[Number(/^\d+/.exec(tokenD)[0])]]);
    expect(digit).toBeGreaterThan(0);
    expect(byDigit).toEqual([{ user: 7 }]);
  });

  test('THE ROUTE: [0], the leading digits as a number, true and an object change nobody\'s password', async () => {
    for (const token of [[0], Number(/^\d+/.exec(tokenD)[0]), true, { reset_token: 1 }]) {
      expect(await reset(token)).toBe(400);
    }
    expect([await hashOf(6), await hashOf(7), await hashOf(8)]).toEqual(['old-hash-6', 'old-hash-7', 'old-hash-8']);
    const [[left]] = await conn.query('SELECT COUNT(*) AS n FROM user_secrets WHERE reset_token IS NOT NULL');
    expect(Number(left.n)).toBe(2);
  });

  test('THE ROUTE: text that is a number, or a prefix, matches nothing', async () => {
    for (const token of ['0', /^\d+/.exec(tokenD)[0], tokenA.slice(0, 21), tokenA.toLowerCase() === tokenA ? tokenA.toUpperCase() : tokenA.toLowerCase()]) {
      expect(await reset(token)).toBe(400);
    }
    expect([await hashOf(6), await hashOf(7)]).toEqual(['old-hash-6', 'old-hash-7']);
  });

  test('THE ROUTE: the real token resets exactly its own account, once', async () => {
    expect(await reset(tokenA)).toBe(200);
    expect(await hashOf(6)).toMatch(/^\$2[aby]\$12\$/);
    expect([await hashOf(7), await hashOf(8)]).toEqual(['old-hash-7', 'old-hash-8']);
    const [[row]] = await conn.query('SELECT reset_token, reset_expires FROM user_secrets WHERE user = 6');
    expect(row).toEqual({ reset_token: null, reset_expires: null });
    expect(await reset(tokenA)).toBe(400);
  });

  test('THE ROUTE: the reset ends that account\'s AI-app connections and nobody else\'s, and says so in the audit log', async () => {
    const [c] = await conn.query("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES ('https://ai.example.test/client.json', 'Example AI', '[]', UTC_TIMESTAMP())");
    const grant = async (user) => (await conn.query(
      "INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version) VALUES (?, ?, 'https://ai.example.test/cb', 'https://app.example.test/mcp', 'app.example.test', 1)", [user, c.insertId]))[0].insertId;
    const mine = await grant(6); const theirs = await grant(7);
    await conn.query("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, spent_at, successor_enc, successor_until) VALUES (REPEAT('a', 64), 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 1 DAY, UTC_TIMESTAMP(), 'ENCv1:x', UTC_TIMESTAMP() + INTERVAL 1 MINUTE)", [mine]);

    expect(await reset(tokenA)).toBe(200);

    const [rows] = await conn.query('SELECT id, revoked_at IS NOT NULL AS ended, revoked_reason, revoked_by FROM mcp_grants ORDER BY id');
    expect(rows).toEqual([{ id: mine, ended: 1, revoked_reason: 'password_change', revoked_by: null }, { id: theirs, ended: 0, revoked_reason: null, revoked_by: null }]);
    expect((await conn.query('SELECT successor_enc FROM mcp_tokens'))[0]).toEqual([{ successor_enc: null }]);
    const [audit] = await conn.query("SELECT tool, user_id, status, details FROM admin_audit_log WHERE status = 'grants_revoked'");
    expect(audit).toHaveLength(1);
    expect([audit[0].tool, audit[0].user_id]).toEqual(['mcpOauth', null]);
    expect(typeof audit[0].details === 'string' ? JSON.parse(audit[0].details) : audit[0].details).toEqual({ reason: 'password_change', user: 6, grants: [mine] });
  });

  // ── forgot-password stores its token only if the reset address is still the
  // one it read (P1a-3c). `<=>` because recovery_email is NULL for most people:
  // with `=`, NULL = NULL is not true and nobody without a recovery address
  // could ever be sent a link. A mocked database shows neither.
  describe('forgot-password: the token write is conditional on both addresses, NULL-safe', () => {
    let app2; let srv2; let base2; let mail; let between;
    const tokenOf = async (u) => (await conn.query('SELECT reset_token AS t FROM user_secrets WHERE user = ?', [u]))[0][0].t;
    const forgot = async (identifier) => {
      const r = await fetch(base2 + '/auth/forgot-password', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier }) });
      await new Promise((res) => setTimeout(res, 30));
      return r.text();
    };
    beforeEach(async () => {
      between = null;
      mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
      // The route's own connection, with one seam: a statement run just before its transaction reads the two addresses again.
      // The write runs in a transaction, so the pool's connection carries the seam; the change between is another session's.
      const db = {
        query: (sql, params) => pool.query(sql, params),
        getConnection: async () => {
          const c = await pool.getConnection();
          const query = async (sql, params) => {
            if (/^SELECT user FROM users WHERE user = \? AND recovery_email <=> \?/.test(String(sql)) && between) { const b = between; between = null; await conn.query(b[0], b[1]); }
            return c.query(sql, params);
          };
          return { query, beginTransaction: () => c.beginTransaction(), commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(), destroy: () => c.destroy() };
        },
      };
      app2 = express();
      app2.use(express.json());
      app2.use((req, _res, next) => { req.db = db; next(); });
      app2.use(require('../routes/auth.password'));
      await new Promise((r) => { srv2 = http.createServer(app2).listen(0, '127.0.0.1', r); });
      base2 = `http://127.0.0.1:${srv2.address().port}`;
    });
    afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => srv2.close(r)); });
    const linkMail = () => mail.mock.calls.filter((c) => c[1].subject === 'Password Reset Request');

    test('no recovery address (NULL on both sides): the token is stored and the link goes to the staff address', async () => {
      await forgot('idle.person');
      const t = await tokenOf(8);
      expect(t).toMatch(/^[A-Za-z0-9]{22}$/);
      expect(linkMail().map((c) => c[1].to)).toEqual(['idle.person@firm.example.test']);
      expect(linkMail()[0][1].html).toContain(t);
    });

    test('a recovery address set: stored, and the link goes there', async () => {
      await conn.query("UPDATE users SET recovery_email = 'idle@home.example.test' WHERE user = 8");
      await forgot('idle.person');
      expect(await tokenOf(8)).toMatch(/^[A-Za-z0-9]{22}$/);
      expect(linkMail().map((c) => c[1].to)).toEqual(['idle@home.example.test']);
    });

    test.each([
      ['a recovery address set in between', "UPDATE users SET recovery_email = 'idle@home.example.test' WHERE user = 8", null],
      ['the recovery address cleared in between', 'UPDATE users SET recovery_email = NULL WHERE user = 8', "UPDATE users SET recovery_email = 'idle@home.example.test' WHERE user = 8"],
      ['the staff address changed in between', "UPDATE users SET email = 'moved@home.example.test' WHERE user = 8", null],
    ])('%s: no token is stored and no link is mailed; the answer is the same as for nobody', async (_n, change, first) => {
      if (first) await conn.query(first);
      const quiet = await forgot('nobody.at.all');
      between = [change, []];
      const answer = await forgot('idle.person');
      expect(between).toBe(null);                 // the seam ran: the change really landed before the write
      expect(answer).toBe(quiet);
      expect(await tokenOf(8)).toBe(null);
      expect(linkMail()).toEqual([]);
    });
  });

  // ── update-profile: the address judged is the address stored (P1a-3c review).
  // users.email is varchar(50) and production's SQL mode is relaxed, so the
  // engine cuts a longer value to fit and says nothing. A fake database cannot
  // cut anything, which is how a padded address got past the first tests.
  describe('update-profile: a padded address is not a way to change it without the password', () => {
    let srv3; let base3;
    const emailOf = async (u) => (await conn.query('SELECT email AS e FROM users WHERE user = ?', [u]))[0][0].e;
    const PADDED = ' '.repeat(40) + 'idle.person@firm.example.test';
    const save = async (email) => {
      const jwt = require('jsonwebtoken');
      const token = jwt.sign({ sub: 8, username: 'idle.person', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });
      const r = await fetch(base3 + '/api/auth/update-profile', { method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ user_fname: 'Idle', user_lname: 'Person', username: 'idle.person', email, phone: '', allow_sms: 0, task_remind_freq: '' }) });
      return r.status;
    };
    beforeEach(async () => {
      process.env.JWT_SECRET = 'auth-reset-hardening-twin-secret';
      jest.spyOn(console, 'error').mockImplementation(() => {});      // the request log's table is not built here; its write is best-effort
      const app3 = express();
      app3.use(express.json());
      app3.use((req, _res, next) => { req.db = conn; next(); });
      app3.use(require('../routes/auth.profile'));
      await new Promise((r) => { srv3 = http.createServer(app3).listen(0, '127.0.0.1', r); });
      base3 = `http://127.0.0.1:${srv3.address().port}`;
    });
    afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => srv3.close(r)); });

    test('THE ENGINE: forty leading spaces and the end of the address is cut off — why the route must never hand it one', async () => {
      await conn.query('UPDATE users SET email = ? WHERE user = 7', [PADDED.replace('idle', 'staf')]);
      const stored = await emailOf(7);
      expect(stored).toHaveLength(50);
      expect(stored.trim()).toBe('staf.perso');
    });

    test('THE ROUTE: the padded address is the same address — saved with no password, and the row is untouched', async () => {
      expect(await save(PADDED)).toBe(200);
      expect(await emailOf(8)).toBe('idle.person@firm.example.test');
    });

    test('THE ROUTE: a new address with no password, padded or not, long or not, changes nothing', async () => {
      for (const email of ['other@home.example.test', ' '.repeat(40) + 'other@home.example.test', 'x'.repeat(40) + '@firm.example.test', PADDED.replace('.test', '.testing')]) {
        expect(await save(email)).toBe(400);
        expect(await emailOf(8)).toBe('idle.person@firm.example.test');
      }
    });
  });

  test('THE ROUTE: an expired token is refused', async () => {
    await conn.query('UPDATE user_secrets SET reset_expires = NOW() - INTERVAL 1 MINUTE WHERE user = 7');
    expect(await reset(tokenD)).toBe(400);
    expect(await hashOf(7)).toBe('old-hash-7');
  });
});
