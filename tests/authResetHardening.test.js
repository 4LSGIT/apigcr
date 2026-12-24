// tests/authResetHardening.test.js
//
/**
 * The staff password routes take TEXT, and the reset columns leave by no
 * other door (2026-12-23).
 *
 * WHY. mysql2 writes an array parameter as a bare list — `[0]` becomes the
 * number 0 — and MySQL compares a string column to a number numerically, where
 * every value that does not start with a digit 1–9 equals 0. So a JSON body
 * `{"token":[0]}` reached `WHERE reset_token = ?` as `reset_token = 0` and
 * matched almost any outstanding reset link: a password reset with no email
 * read. The real-engine proof is tests/authResetHardening.mysql.test.js; held
 * HERE, in every CI run, is that nothing but text ever reaches a statement:
 * the database below THROWS on any statement whose parameters are not all
 * plain strings / numbers / Dates / null.
 *
 * Also held: users.reset_token, reset_expires and recovery_email are refused
 * by the template resolver and query_db, and stripped by every route that
 * returns a users row.
 *
 * Every name and value here is made up.
 */
'use strict';

process.env.JWT_SECRET = 'auth-reset-hardening-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const GOOD = 'Ab3'.repeat(7) + 'Z';                 // 22 base62 — the shape of a reset token; not a real one
const NOT_TEXT = [[0], [GOOD], ['0'], [], 0, 7, 1e-320, true, { reset_token: 1 }, { length: 22 }, [[0]], null];

let server; let base; let db; let mail;

function makeDb() {
  const d = {
    statements: [],
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      for (const p of params) {
        if (!(p === null || typeof p === 'string' || typeof p === 'number' || p instanceof Date)) {
          throw new Error(`a non-text parameter reached SQL: ${JSON.stringify(p)} in ${f.slice(0, 60)}`);
        }
      }
      d.statements.push([f, params]);
      const g = d.g.handle(f, params); if (g) return g;
      if (f.startsWith('UPDATE users SET password_hash = ?')) d.order.push('password');
      if (/^INSERT INTO (jwt_api_audit_log|admin_audit_log)/.test(f)) return [{}, []];
      if (f.startsWith('SELECT user, username FROM users WHERE reset_token = ?')) return [params[0] === GOOD ? [{ user: 7, username: 'staff.person' }] : [], []];
      if (f.startsWith('UPDATE users SET password_hash = ?')) return [{ affectedRows: d.linkGone ? 0 : 1 }, []];
      if (f.startsWith('SELECT user, username, email')) return [[], []];
      if (f.startsWith('SELECT user, username, user_type, user_auth, roles, password_hash, password_version FROM users WHERE username = ?')) return [[], []];
      if (f === 'SELECT password_hash, password_version FROM users WHERE user = ?') return [[], []];
      throw new Error('unexpected SQL: ' + f.slice(0, 100));
    },
  };
  d.g = require('./helpers/grantsFake').grantsFake(d);
  return d;
}

beforeEach(async () => {
  jest.resetModules();
  db = makeDb();
  mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/auth.password'));
  app.use(require('../routes/auth.login'));
  app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
  await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

async function post(p, body, token) {
  const r = await fetch(base + p, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  let json = null; try { json = await r.json(); } catch (_) { /* not json */ }
  return { status: r.status, json };
}
const sqlOn = (re) => db.statements.filter(([f]) => re.test(f));

describe('POST /auth/reset-password', () => {
  // The route allows 5 requests per address per 15 minutes; each test boots a fresh router.
  test.each([[NOT_TEXT.slice(0, 4)], [NOT_TEXT.slice(4, 8)], [NOT_TEXT.slice(8)]])('a token that is not text never reaches the database: 400 (%j)', async (tokens) => {
    for (const token of tokens) {
      const r = await post('/auth/reset-password', { token, new_password: 'a new password' });
      expect(r.status).toBe(400);
    }
    expect(db.statements).toEqual([]);
  });

  test('text that is not a token\'s shape gets the unknown-link answer with no query', async () => {
    for (const token of ['0', GOOD + 'x', GOOD.slice(1), `${GOOD.slice(0, 21)}-`, ' ' + GOOD.slice(1)]) {
      const r = await post('/auth/reset-password', { token, new_password: 'a new password' });
      expect([r.status, r.json.error]).toEqual([400, 'Invalid or expired reset link. Please request a new one.']);
    }
    expect(db.statements).toEqual([]);
  });

  test('a new password that is not text is refused before anything is read', async () => {
    for (const new_password of [['abcd'], { length: 9 }, 12345, true]) {
      expect((await post('/auth/reset-password', { token: GOOD, new_password })).status).toBe(400);
    }
    expect(db.statements).toEqual([]);
  });

  test('both shapes of real token still work: 22 base62 and the legacy 64 hex', async () => {
    const r = await post('/auth/reset-password', { token: GOOD, new_password: 'a new password' });
    expect([r.status, r.json.status]).toEqual([200, 'success']);
    expect(sqlOn(/^SELECT user, username FROM users WHERE reset_token/)[0][1]).toEqual([GOOD]);
    expect(sqlOn(/^UPDATE users SET password_hash/)).toHaveLength(1);
    const hex = 'a1'.repeat(32);
    expect((await post('/auth/reset-password', { token: hex, new_password: 'a new password' })).json.error).toMatch(/Invalid or expired/);
    expect(sqlOn(/WHERE reset_token/)[1][1]).toEqual([hex]);
  });

  test('lib/token mints only what the shape accepts', () => {
    const { generateToken } = require('../lib/token');
    const src = fs.readFileSync(path.join(__dirname, '../routes/auth.password.js'), 'utf8');
    const re = new RegExp(/const RESET_TOKEN_RE = \/(.+)\/;/.exec(src)[1]);
    for (let i = 0; i < 200; i++) expect(re.test(generateToken())).toBe(true);
  });
});

describe('the other password routes', () => {
  test('forgot-password: an identifier that is not text is a 400 and no query; text still gets the same generic answer', async () => {
    for (const identifier of [[0], ['a', 'b'], 0, { username: 1 }]) {
      expect((await post('/auth/forgot-password', { identifier })).status).toBe(400);
    }
    expect(db.statements).toEqual([]);
    expect(mail).not.toHaveBeenCalled();
    const r = await post('/auth/forgot-password', { identifier: 'nobody.at.all' });
    expect([r.status, r.json.status]).toEqual([200, 'success']);
    expect(db.statements).toHaveLength(1);
  });

  test('login: a username or password that is not text is a 400 and no query', async () => {
    for (const body of [{ username: [0], password: 'x' }, { username: { a: 1 }, password: 'x' }, { username: 'staff.person', password: ['x'] }, { username: 0, password: 'x' }]) {
      expect((await post('/login', body)).status).toBe(400);
    }
    expect(db.statements).toEqual([]);
    expect((await post('/login', { username: 'staff.person', password: 'x' })).status).toBe(401);
  });

  test('change-password: passwords that are not text are a 400 before the row is read', async () => {
    const token = jwt.sign({ sub: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    for (const body of [{ current_password: ['x'], new_password: 'abcd' }, { current_password: 'x', new_password: ['abcd'] }, { current_password: 'x', new_password: { length: 9 } }]) {
      expect((await post('/api/auth/change-password', body, token)).status).toBe(400);
    }
    expect(sqlOn(/password_hash/)).toEqual([]);
  });
});

describe('a task\'s link type is text', () => {
  // routes/api.tasks.js checks mailbox access only when link_type === 'email'. An array ['email'] is not, yet it
  // stringified to 'email' in the vocabulary check and in SQL — an email link with the access check skipped.
  const none = { query: async () => { throw new Error('queried'); }, getConnection: async () => { throw new Error('queried'); } };
  test.each([[['email']], [['case']], [{ toString: () => 'email' }], [5]])('createTask and updateTask refuse link type %j before any query', async (t) => {
    const tasks = require('../services/taskService');
    await expect(tasks.createTask(none, { title: 't', to: 7, from: 7, link_type: t, link_id: '1' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/link_type must be one of/) });
    await expect(tasks.updateTask(none, 1, { task_link_type: t, task_link_id: '1' }, 7)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/task_link_type must be one of/) });
  });
  test('the words themselves still pass the vocabulary check', async () => {
    const tasks = require('../services/taskService');
    await expect(tasks.createTask(none, { title: 't', to: 7, from: 7, link_type: 'email', link_id: '1' })).rejects.toThrow(/queried/);
  });
});

describe('the reset columns leave by no other door', () => {
  const SECRET = ['reset_token', 'reset_expires', 'recovery_email', 'password_version'];

  test.each(SECRET)('the template resolver refuses {{users.%s}} — by name, before any query', async (col) => {
    const { resolve, BLOCKED_COLUMNS } = require('../services/resolverService');
    expect(BLOCKED_COLUMNS.users).toEqual(expect.arrayContaining(['password_hash', ...SECRET]));
    const none = { query: async () => { throw new Error('queried'); } };
    const r = await resolve({ db: none, text: `x {{users.${col}}} y`, refs: { users: { user: 6 } } }).catch((e) => ({ thrown: String(e.message) }));
    expect(JSON.stringify(r)).toMatch(new RegExp(`users\\.${col}' is not accessible`));
    expect(JSON.stringify(r)).not.toMatch(/queried/);
  });

  test.each(SECRET)('query_db refuses users.%s', (col) => {
    const src = fs.readFileSync(path.join(__dirname, '../lib/internal_functions/db.js'), 'utf8');
    const m = /const QUERY_DB_BLOCKED_COLUMNS = \{[\s\S]*?users: \[([^\]]*)\]/.exec(src);
    expect(m[1].split(',').map((s) => s.trim().replace(/'/g, ''))).toContain(col);
  });

  test('every route file that reads a whole users row strips them — and no other file reads one', () => {
    const dir = path.join(__dirname, '../routes');
    const whole = fs.readdirSync(dir).filter((f) => f.endsWith('.js'))
      .filter((f) => /SELECT\s+(?:u\.)?\*\s+FROM\s+users\b/i.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(whole.sort()).toEqual(['api.firmData.js', 'api.users.js', 'auth.profile.js']);
    for (const f of whole) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      const m = /const USER_STRIP = \[([^\]]*)\];/.exec(src);
      expect(m).toBeTruthy();
      expect(m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).sort()).toEqual(['password', 'password_hash', 'password_version', 'recovery_email', 'reset_expires', 'reset_token']);
      // …and every such read goes through the strip
      const reads = src.split('\n').filter((l) => /SELECT\s+(?:u\.)?\*\s+FROM\s+users\b/i.test(l)).length;
      expect((src.match(/stripUser\(/g) || []).length - 1).toBeGreaterThanOrEqual(reads);   // minus its definition
    }
  });
});

// MCP OAuth P1a-4 (lib/mcpOauthUserRevoke.js). Real statements: tests/mcpOauthP1a4.mysql.test.js.
describe('a password reset ends the AI-app connections made under the old one', () => {
  const seed = () => db.grants.push({ id: 31, user_id: 7, revoked_at: null }, { id: 32, user_id: 8, revoked_at: null });
  const state = () => db.grants.map((g) => [g.id, g.revoked_reason || null, g.revoked_by ?? null]);
  const sqlOf = (re) => db.statements.filter(([f]) => re.test(f));

  test('the account\'s own, by nobody (a public link), before the password is written', async () => {
    seed();
    const r = await post('/auth/reset-password', { token: GOOD, new_password: 'a new password' });
    expect(r.status).toBe(200);
    expect(state()).toEqual([[31, 'password_change', null], [32, null, null]]);
    // ONE transaction: the hash (and password_version + 1) first — that takes the person's row — then the connections
    expect(db.order).toEqual(['password', 'grants:7']);
    expect(db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    expect(sqlOf(/^UPDATE users SET password_hash/).map(([f, p]) => [f, p.slice(1)])).toEqual([['UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires = NULL, password_version = password_version + 1 WHERE user = ? AND reset_token = ? AND reset_expires > NOW()', [7, GOOD]]]);
    const audit = sqlOf(/^INSERT INTO admin_audit_log/).filter(([, p]) => p.includes('grants_revoked'));
    expect(audit).toHaveLength(1);
    expect(audit[0][1]).toContain('mcpOauth');
  });

  test('the link was used or cleared while the new hash was computed: the usual 400, nothing ended', async () => {
    seed();
    db.linkGone = true;
    const r = await post('/auth/reset-password', { token: GOOD, new_password: 'a new password' });
    expect([r.status, r.json.error]).toEqual([400, 'Invalid or expired reset link. Please request a new one.']);
    expect([state()[0][1], db.order]).toEqual([null, ['password']]);
  });

  test('a bad token ends nothing; a failure to end them leaves the password and the link alone', async () => {
    seed();
    expect((await post('/auth/reset-password', { token: 'B'.repeat(22), new_password: 'a new password' })).status).toBe(400);
    expect([state()[0][1], db.order]).toEqual([null, []]);
    db.g.failNext = new Error('db down');
    expect((await post('/auth/reset-password', { token: GOOD, new_password: 'a new password' })).status).toBe(500);
    // the hash was written INSIDE the transaction that failed: rolled back with it (on a real engine: tests/mcpOauthP1a4.mysql.test.js)
    expect(db.order).toEqual(['password', 'grants:7']);
    expect(db.tx).toEqual({ begun: 1, committed: 0, rolledBack: 1 });
  });
});
