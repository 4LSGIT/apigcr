/**
 * REAL-ENGINE TWIN of the staff names (users.user_title / user_pname /
 * user_name_style, lib/staffName.js): scripts/staffNameMigrate.js run twice,
 * and from a half-done state; {{staff.X}} through the real resolver;
 * lookup_user; both editors writing the real row, and leaving it alone when the
 * keys are absent.
 *
 * GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE. A THROWAWAY database whose
 * name ends in _test, loaded with ref/database.sql:
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_sn_test npx jest --runInBand tests/staffName.mysql.test.js
 * It drops the three columns first when present, and deletes the users 5 / 6 it seeds.
 */
'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[staffName.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'staff-name-twin-secret';
process.env.SU_RATE_LIMIT_USERS = '10000';

maybe('staff names on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const http = require('http');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const mig = require('../scripts/staffNameMigrate');
  const { resolve } = require('../services/resolverService');
  const fns = require('../lib/internal_functions');
  const COLS = Object.keys(mig.COLUMNS);
  let pool; let conn; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const names = async (u) => (await q('SELECT user_title, user_pname, user_name_style FROM users WHERE user = ?', [u]))[0];
  const say = async (text) => (await resolve({ db: pool, text, refs: { staff_user: 5 } })).text;

  async function call(method, url, user, body) {
    const token = jwt.sign({ sub: String(user), username: 'u' + user, user_auth: 'authorized', roles: user === 6 ? ['it', 'admin', 'su'] : ['staff'], aud: 'staff' }, process.env.JWT_SECRET);
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    if (user === 6) headers['x-su-elevation'] = require('../lib/auth.superuser').mintElevationToken(6);
    const r = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  }

  beforeAll(async () => {
    const cfg = { ...TWIN.config, timezone: 'Z' };
    pool = mysql.createPool({ ...cfg, connectionLimit: 4 });
    conn = await mysql.createConnection(cfg);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    for (const c of COLS) {
      const [[has]] = await conn.query(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`, [c]);
      if (Number(has.n)) await conn.query(`ALTER TABLE users DROP COLUMN \`${c}\``);
    }
    await q('DELETE FROM users WHERE user IN (5, 6)');
    for (const [id, f, l] of [[5, 'Shoshana', 'Beitner'], [6, 'Fred', 'Example']]) {
      // user_real_name is a DIFFERENT name on purpose: only {{staff.name}} shows it.
      await q(`INSERT INTO users (user, username, user_type, user_name, user_real_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles, email)
               VALUES (?, ?, 1, ?, ?, ?, ?, 'xx', 'authorized', 0, ?, ?)`, [id, 'u' + id, f, `${f} Othername`, f, l, id === 6 ? 'it,admin,su' : 'staff', `u${id}@twin.test`]);
    }
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = pool; next(); });
    app.use(require('../routes/auth.profile'));
    app.use(require('../routes/admin.users'));
    app.use(require('../routes/api.users'));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) { await q('DELETE FROM users WHERE user IN (5, 6)').catch(() => {}); await pool.end(); }
    if (conn) await conn.end();
  });

  test('the migration: CHECK writes nothing, apply adds three, again adds none, a half-done state is finished', async () => {
    const run = async (apply) => { const l = []; const r = await mig.run(conn, { apply, log: (x) => l.push(x) }); return { ok: r.ok, text: l.join('\n') }; };
    expect((await run(false)).text).toMatch(/nothing written/);
    await expect(names(5)).rejects.toThrow(/Unknown column/);
    expect((await run(true)).text).toMatch(/added users\.user_title, users\.user_pname, users\.user_name_style[\s\S]*GO — the columns are live/);
    expect((await run(true)).text).toMatch(/nothing left to do/);
    await conn.query('ALTER TABLE users DROP COLUMN user_pname');
    expect((await run(true)).text).toMatch(/✓ added users\.user_pname\n/);
    expect(await names(5)).toEqual({ user_title: null, user_pname: null, user_name_style: null });
  });

  test('the resolver and lookup_user: as before with nothing set, then by title', async () => {
    expect(await say('{{staff.goes_by}}|{{staff.formal_name}}|{{staff.pname}}')).toBe('Shoshana|Shoshana Beitner|Shoshana');
    expect(await say('{{staff.name}}')).toBe('Shoshana Othername');   // the stored full name, and nowhere else
    expect((await fns.lookup_user({ user: '5' }, pool)).output).toMatchObject({ formal_name: 'Shoshana Beitner', user_real_name: 'Shoshana Othername' });
    await q("UPDATE users SET user_title = 'Mrs.', user_name_style = 'formal' WHERE user = 5");
    expect(await say('{{staff.goes_by}}|{{staff.formal_name}}|{{staff.fname}}')).toBe('Mrs. Beitner|Mrs. Beitner|Shoshana');
    const { output } = await fns.lookup_user({ user: '5' }, pool);
    expect(output).toMatchObject({ goes_by: 'Mrs. Beitner', formal_name: 'Mrs. Beitner', user_fname: 'Shoshana' });
  });

  const profile = { user_fname: 'Shoshana', user_lname: 'Beitner', username: 'u5', email: 'u5@twin.test', allow_sms: 0, task_remind_freq: '' };
  test('My Settings: absent keys leave the row alone; present ones are written; a bad style is refused', async () => {
    expect((await call('POST', '/api/auth/update-profile', 5, profile)).status).toBe(200);
    expect(await names(5)).toEqual({ user_title: 'Mrs.', user_pname: null, user_name_style: 'formal' });
    expect((await call('POST', '/api/auth/update-profile', 5, { ...profile, user_title: '', user_pname: 'Shosh', user_name_style: 'preferred' })).status).toBe(200);
    expect(await names(5)).toEqual({ user_title: null, user_pname: 'Shosh', user_name_style: 'preferred' });
    expect((await call('POST', '/api/auth/update-profile', 5, { ...profile, user_name_style: 'x' })).status).toBe(400);
    // what the shell greets by comes back with the save, and on /me
    const full = await call('POST', '/api/auth/update-profile', 5, { ...profile, user_name_style: 'full' });
    expect(full.body.user).toMatchObject({ goes_by: 'Shoshana Beitner', user_name_style: 'full' });
    expect((await call('GET', '/api/users/me', 5)).body.user.goes_by).toBe('Shoshana Beitner');
  });

  test('the Users page route writes and lists them', async () => {
    const r = await call('PATCH', '/api/admin/users/5', 6, { user_title: 'Mrs.', user_pname: '', user_name_style: 'formal' });
    expect([r.status, r.body.message]).toEqual([200, undefined]);
    expect(await names(5)).toEqual({ user_title: 'Mrs.', user_pname: null, user_name_style: 'formal' });
  });
});
