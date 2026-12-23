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
  let conn; let server; let base; let tokenA; let tokenD;
  const hashOf = async (u) => (await conn.query('SELECT password_hash AS h FROM users WHERE user = ?', [u]))[0][0].h;

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");   // production's relaxed mode
  });
  afterAll(async () => { if (conn) await conn.end(); });

  beforeEach(async () => {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query('DROP TABLE IF EXISTS users');
    await conn.query(usersDdl());
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    // one token that starts with a letter (numerically 0), one that starts with a digit 1–9
    do { tokenA = generateToken(); } while (!/^[A-Za-z]/.test(tokenA));
    do { tokenD = generateToken(); } while (!/^[1-9]/.test(tokenD));
    await conn.query(
      `INSERT INTO users (user, username, user_auth, roles, email, password_hash, reset_token, reset_expires) VALUES
         (6, 'root.person', 'authorized', 'it,su', 'root.person@firm.example.test', 'old-hash-6', ?, NOW() + INTERVAL 30 MINUTE),
         (7, 'staff.person', 'authorized', 'staff', 'staff.person@firm.example.test', 'old-hash-7', ?, NOW() + INTERVAL 30 MINUTE),
         (8, 'idle.person', 'authorized', 'staff', 'idle.person@firm.example.test', 'old-hash-8', NULL, NULL)`, [tokenA, tokenD]);
    jest.resetModules();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = conn; next(); });
    app.use(require('../routes/auth.password'));
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { await new Promise((r) => server.close(r)); });

  const reset = async (token, new_password = 'a new password') => {
    const r = await fetch(base + '/auth/reset-password', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, new_password }) });
    return r.status;
  };

  test('THE ENGINE: the route\'s statement, handed [0], matches a token it was never given — this is why the route must refuse it', async () => {
    const [rows] = await conn.query('SELECT user, username FROM users WHERE reset_token = ? AND reset_expires > NOW() LIMIT 1', [[0]]);
    expect(rows).toEqual([{ user: 6, username: 'root.person' }]);
    const digit = Number(tokenD[0]);
    const [byDigit] = await conn.query('SELECT user FROM users WHERE reset_token = ? AND reset_expires > NOW()', [[Number(/^\d+/.exec(tokenD)[0])]]);
    expect(digit).toBeGreaterThan(0);
    expect(byDigit).toEqual([{ user: 7 }]);
  });

  test('THE ROUTE: [0], the leading digits as a number, true and an object change nobody\'s password', async () => {
    for (const token of [[0], Number(/^\d+/.exec(tokenD)[0]), true, { reset_token: 1 }]) {
      expect(await reset(token)).toBe(400);
    }
    expect([await hashOf(6), await hashOf(7), await hashOf(8)]).toEqual(['old-hash-6', 'old-hash-7', 'old-hash-8']);
    const [[left]] = await conn.query('SELECT COUNT(*) AS n FROM users WHERE reset_token IS NOT NULL');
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
    const [[row]] = await conn.query('SELECT reset_token, reset_expires FROM users WHERE user = 6');
    expect(row).toEqual({ reset_token: null, reset_expires: null });
    expect(await reset(tokenA)).toBe(400);
  });

  test('THE ROUTE: an expired token is refused', async () => {
    await conn.query('UPDATE users SET reset_expires = NOW() - INTERVAL 1 MINUTE WHERE user = 7');
    expect(await reset(tokenD)).toBe(400);
    expect(await hashOf(7)).toBe('old-hash-7');
  });
});
