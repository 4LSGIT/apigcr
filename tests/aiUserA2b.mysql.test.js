// tests/aiUserA2b.mysql.test.js
//
// AI user A2b on real MySQL: making and managing an AI user (lib/userKind.js)
// through the REAL routes/admin.users.js behind the REAL superuser chain, and
// the alert services/taskService.js raises when a task names a hidden AI user,
// through the REAL lib/alerting.js, on a pool.
//
// Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
// production proxy port; tests/helpers/twinUrl.js judges it). Give it its OWN
// database (yc_a2b_users_test): it drops and rebuilds users, user_secrets,
// tasks, system_alerts, alert_state, admin_audit_log, jwt_api_audit_log,
// mcp_grants and mcp_tokens, every one from ref/database.sql (the CREATE and
// its key / auto-increment blocks), which sibling twins build too. It changes
// no server global. No name here is real.
//
// What it pins on the engine (a stand-in database cannot):
//   - the row an AI user's create writes, column by column, on the production
//     column types: nothing truncated, nothing defaulted by surprise, and
//     its user_secrets row with no password in it;
//   - users.username has NO unique key, so the create decides "free" under a
//     lock on the whole table: creates sent at once get different usernames
//     and ids, the same name sent at once makes one AI user, and one place
//     under the cap is taken once;
//   - THE LOCK under real concurrency: enables sent at once, and edits that
//     enable mixed with creates, never pass the cap; a rename racing two
//     creates leaves one active user with the name; and more creates at once
//     than the pool has connections all finish (nothing inside the
//     transaction waits for the pool);
//   - one active user per name from both sides (a disabled person, an AI
//     user that took their name, the person enabled again; AI and AI);
//   - second review: an edit that enables is judged on the LOCKED row (the
//     request is paused after its first read while the row is disabled and
//     its place or name taken); a username is one row's (a person's create
//     racing an AI user's for ai-1, two creates and two edits of one
//     username); a person's own profile form does not take an active AI
//     user's name, alone or racing its create; a lock held elsewhere is a 503
//     in about five seconds, and no pooled connection keeps the short wait;
//   - a name is stored normalised, on the production column;
//   - the id: users.user is a signed tinyint. With the counter at 127 one
//     more is made (id 127) and the next is refused with 409, and the engine's
//     own error for an insert past the end is one the route reads the same;
//   - the cap counts AI users that are not disabled, on create and on enable;
//   - disable on a row with no password and no connection, then enable: no
//     password is stored by either;
//   - the open-task count by task status;
//   - the alert: one row a day for each (site, user, holder or sender), by
//     system_alerts' own unique key.
//
// Run (three ways: the URL unset, a URL the gate refuses, the scratch server):
//   npx jest --runTestsByPath tests/aiUserA2b.mysql.test.js --runInBand
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3999/yc_a2b_users npx jest --runTestsByPath tests/aiUserA2b.mysql.test.js --runInBand
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_a2b_users_test npx jest --runTestsByPath tests/aiUserA2b.mysql.test.js --runInBand
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai-user-a2b-mysql-test-secret';
process.env.SU_RATE_LIMIT_USERS = '100000';

const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { withTransaction } = require('../lib/withTransaction');
const { mintElevationToken } = require('../lib/auth.superuser');
const userKind = require('../lib/userKind');
const taskService = require('../services/taskService');

// The URL is judged ONCE, here; refused, the suite is skipped: no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[aiUserA2b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'user_secrets', 'tasks', 'system_alerts', 'alert_state', 'admin_audit_log', 'jwt_api_audit_log', 'mcp_grants', 'mcp_tokens'];

const SU = 6;
const CAP = 'At most 10 AI users can be active at once. Disable one first.';
const NO_ID = 'No user id is left: a firm holds at most 127 users, and ids are not used twice';

d('AI user A2b on real MySQL', () => {
  let pool; let server; let base; let gate = null;
  // a wait that ends: a request that never answers fails the test instead of hanging it
  const within = (ms, p, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what}: no answer in ${ms} ms`)), ms).unref())]);
  // hold the next pool statement that fits `match` after it is answered → { reached, release() }
  const holdAfter = (match) => { let reached; let release; const g = { match, release: new Promise((r) => { release = r; }) }; const at = new Promise((r) => { reached = r; }); g.reached = reached; gate = g; return { reached: at, release }; };
  const PATCH_READ = /^SELECT user, username, user_name, user_type, ai_as_staff, user_auth, roles, task_remind_freq/;
  const BUSY = 'Another change to the users list is in progress. Try again in a moment.';
  // the own-profile form, signed in as `sub`
  async function profile(sub, body) {
    const token = jwt.sign({ sub, username: 'u' + sub, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const r = await fetch(base + '/api/auth/update-profile', { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ username: 'u' + sub, email: `u${sub}@home.example.test`, ...body }) });
    return { status: r.status, json: await r.json() };
  }
  // active users that share a name with an active AI user: [ai, other, name]
  const clashes = async () => {
    const rows = (await q('SELECT * FROM users')).filter((u) => userKind.isActive(u));
    const bad = [];
    for (const a of rows.filter(userKind.isAi)) for (const b of rows) if (a.user !== b.user && userKind.nameHolder([b], [a.user_name])) bad.push([a.user, b.user, a.user_name]);
    return bad;
  };
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const TOKEN = () => jwt.sign({ sub: SU, username: 'six', user_type: 1, user_auth: 'authorized', roles: ['it', 'admin', 'su'], aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  async function send(method, path, body) {
    const r = await fetch(base + path, {
      method, signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN(), 'x-su-elevation': mintElevationToken(SU) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  }
  const create = (user_name, as_staff) => send('POST', '/api/admin/users', as_staff === undefined ? { kind: 'ai', user_name } : { kind: 'ai', user_name, as_staff });
  const person = (user, user_name, over = {}) => q(
    `INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral, ai_as_staff) VALUES (?, ?, ?, ?, ?, ?, 'MU', ?, 'staff', 0, ?)`,
    [user, over.username || 'u' + user, over.user_type === undefined ? 1 : over.user_type, user_name, over.user_fname === undefined ? 'Made' : over.user_fname, over.user_lname === undefined ? 'Up' : over.user_lname,
      over.user_auth || 'authorized', over.ai_as_staff || 0]);
  // an AI user as the route makes one: its first name is its name, and it has no last name
  const ai = (user, user_name, over = {}) => person(user, user_name, { user_type: 2, username: 'seed-ai-' + user, user_fname: user_name, user_lname: '', ...over });

  beforeAll(async () => {
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user, password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 8, timezone: 'Z' });
    // the lock wait is NOT set here: lib/usersLock.js sets its own for the lock and puts the server's back, which a test below reads
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await build(pool, TABLES);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    const app = express();
    app.use(express.json());
    // the pool as the routes see it: one statement on the POOL can be held after it is answered (`gate`), to place another
    // request's commit between a request's first read and its transaction
    const db = new Proxy(pool, { get(t, k) {
      if (k === 'query') return async (sql, p) => {
        const r = await t.query(sql, p);
        if (gate && gate.match.test(String(sql))) { const g = gate; gate = null; g.reached(); await g.release; }
        return r;
      };
      const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
    } });
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/admin.users'));
    app.use(require('../routes/auth.profile'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60000);

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) {
      await pool.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of TABLES) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
      await pool.end();
    }
  }, 60000);

  beforeEach(async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await q('ALTER TABLE users AUTO_INCREMENT = 30');
    await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral) VALUES (-1, 'automations', 0, 'Automations', 'Auto', 'Mations', 'AU', 'authorized', 'automation', 0)`);
    await q('UPDATE users SET user = 0 WHERE user = -1');      // an explicit 0 would take the next id
    await person(SU, 'Made Up Six');
    await person(7, 'Made Up Seven');
  });
  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));   // the audit row a route writes after its answer
    jest.restoreAllMocks();
  });

  test('the tables are the production ones: users.user a signed auto-increment tinyint, username with no unique key', async () => {
    const [id] = await q(`SELECT COLUMN_TYPE, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user'`);
    expect([id.COLUMN_TYPE, id.EXTRA]).toEqual(['tinyint', 'auto_increment']);
    const keys = await q(`SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`);
    expect(keys.map((k) => [k.INDEX_NAME, k.COLUMN_NAME])).toEqual([['PRIMARY', 'user']]);
  });

  test('the row a create writes, column by column; its credentials row holds no password; the list says what it is', async () => {
    const name = 'Deadline Watcher Two';        // 20 characters
    expect(name).toHaveLength(20);
    // sent with fullwidth letters, a no-break space and a run of spaces: the normalised name is the one stored
    const r = await create('  \uff24eadline\u00a0 Watcher   Two ', true);
    expect(r).toEqual({ status: 200, json: { status: 'success', user: 30, username: 'ai-1', user_name: name, ai: true, as_staff: true } });
    const [row] = await q('SELECT * FROM users WHERE user = 30');
    expect(row).toEqual({
      username: 'ai-1', user_type: 2, user_real_name: name, user_name: name, user_fname: name, user_lname: '', user_initials: 'DWT',
      user_auth: 'authorized', user: 30, email: null, recovery_email: null, default_phone: null, default_email: null, phone: null,
      allow_sms: 0, ringcentral: 0, task_remind_freq: null, password_version: 0, does_appts: 0, freebusy_calendar_ids: null, user_gcal_id: null,
      roles: 'staff', followup_digest_on: 0, followup_digest_days: null, followup_digest_time: null, task_email_mode: null,
      user_title: null, user_pname: null, user_name_style: null, ai_as_staff: 1,
    });
    expect(await q('SELECT * FROM user_secrets')).toEqual([{ user: 30, password_hash: null, reset_token: null, reset_expires: null }]);
    // everyone has one: the query that finds a user without (ref/AI_CONTEXT.md) finds only the three this test seeded by hand
    expect((await q('SELECT u.user FROM users u LEFT JOIN user_secrets s ON s.user = u.user WHERE s.user IS NULL ORDER BY u.user')).map((r) => r.user)).toEqual([0, SU, 7]);
    const list = await send('GET', '/api/admin/users');
    const made = list.json.users.find((u) => u.user === 30);
    expect([made.ai, made.as_staff, made.has_hash, made.has_password, made.reset_pending]).toEqual([true, true, false, false, false]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const audits = await q("SELECT status, details FROM admin_audit_log WHERE status = 'user_created'");
    expect(audits).toHaveLength(1);
    const details = typeof audits[0].details === 'string' ? JSON.parse(audits[0].details) : audits[0].details;
    expect(details).toEqual({ new_user_id: 30, username: 'ai-1', user_name: name, user_auth: 'authorized', roles: 'staff', with_password: false, ai: true, as_staff: true });
  });

  test('the username: the lowest ai-<n> no row holds, by the column\'s collation (a person\'s AI-1, an accented a\u00ed-2)', async () => {
    await person(8, 'Made Up Eight', { username: 'AI-1' });
    await person(9, 'Made Up Nine', { username: 'a\u00ed-2' });
    expect((await create('Helper')).json.username).toBe('ai-3');
    expect((await create('Helper Two')).json.username).toBe('ai-4');
    const rows = await q('SELECT username, COUNT(*) AS n FROM users GROUP BY username HAVING n > 1');
    expect(rows).toEqual([]);
  });

  test('six creates at once: six AI users, six different usernames and ids (the lock; the column has no unique key)', async () => {
    const out = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F'].map((x) => create('Helper ' + x)));
    expect(out.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(out.map((r) => r.json.username).sort()).toEqual(['ai-1', 'ai-2', 'ai-3', 'ai-4', 'ai-5', 'ai-6']);
    expect(new Set(out.map((r) => r.json.user)).size).toBe(6);
    expect((await q('SELECT COUNT(DISTINCT username) AS n FROM users WHERE user_type = 2'))[0].n).toBe(6);
  });

  test('the same name five times at once: one AI user, four 409', async () => {
    const out = await Promise.all([1, 2, 3, 4, 5].map(() => create('Intake Helper')));
    expect(out.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(out.filter((r) => r.status === 409).every((r) => r.json.message === 'The name "Intake Helper" is already an active user\'s')).toBe(true);
    expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_name = 'Intake Helper'"))[0].n).toBe(1);
  });

  test('a name is the same without case, accents or extra spaces, against every name an active user goes by; a disabled user\'s name is free', async () => {
    await person(8, '\u00cdntake H\u00e9lper');                                  // a person may have an accent; an AI user may not copy the name without it
    await person(9, 'Filing Desk', { user_auth: 'disabled' });
    await q("UPDATE users SET user_real_name = 'Real Name Ten', user_fname = 'First', user_lname = 'Lastname' WHERE user = 7");
    for (const [name, stored] of [['INTAKE HELPER', 'INTAKE HELPER'], ['intake helper ', 'intake helper'], ['Intake  Helper', 'Intake Helper'], ['Intake\u00a0Helper', 'Intake Helper'], ['\uff29ntake Helper', 'Intake Helper'],
      ['real name ten', 'real name ten'], ['First Lastname', 'First Lastname'], ['Made Up Seven', 'Made Up Seven'], ['Automations', 'Automations']]) {
      const r = await create(name);
      expect([name, r.status, r.json.message]).toEqual([name, 409, `The name "${stored}" is already an active user's`]);
    }
    const RULE = "The name can hold only plain English letters, digits, single spaces and . ' & ( ) _ - ; it starts with a letter or a digit and ends with a letter, a digit, a full stop or a closing bracket";
    for (const name of ['\u00cdntake Helper', 'Intake Helper\u200b', 'Int\u0430ke Helper', 'Intake Help\u00ader']) {
      expect([name, await create(name)]).toEqual([name, { status: 400, json: { status: 'error', message: RULE } }]);
    }
    expect((await q('SELECT COUNT(*) AS n FROM users WHERE user_type = 2'))[0].n).toBe(0);
    expect((await create('filing desk')).status).toBe(200);
    expect((await q('SELECT COUNT(*) AS n FROM users WHERE user_type = 2'))[0].n).toBe(1);
  });

  test('enables at once never pass the cap: nine active and six disabled, six enables sent together', async () => {
    for (let round = 0; round < 3; round++) {
      await q('DELETE FROM users WHERE user_type = 2');
      for (let i = 0; i < 9; i++) await ai(40 + i, 'Act ' + i);
      for (let i = 0; i < 6; i++) await ai(60 + i, 'Off ' + i, { user_auth: 'disabled' });
      const out = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => send('POST', `/api/admin/users/${60 + i}/enable`)));
      expect(out.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
      expect(out.filter((r) => r.status === 409).every((r) => r.json.message === CAP)).toBe(true);
      expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_type = 2 AND user_auth <> 'disabled'"))[0].n).toBe(10);
    }
  }, 60000);

  test('edits that enable, enables and creates sent together never pass the cap', async () => {
    for (let round = 0; round < 3; round++) {
      await q('DELETE FROM users WHERE user_type = 2');
      for (let i = 0; i < 9; i++) await ai(40 + i, 'Act ' + i);
      for (let i = 0; i < 5; i++) await ai(60 + i, 'Off ' + i, { user_auth: 'disabled' });
      const out = await Promise.all([
        ...[0, 1, 2].map((i) => send('PATCH', `/api/admin/users/${60 + i}`, { user_auth: 'authorized' })),
        ...[3, 4].map((i) => send('POST', `/api/admin/users/${60 + i}/enable`)),
        ...[0, 1, 2].map((i) => create('New ' + i)),
      ]);
      expect(out.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
      expect(out.filter((r) => r.status === 409).every((r) => r.json.message === CAP)).toBe(true);
      expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_type = 2 AND user_auth <> 'disabled'"))[0].n).toBe(10);
    }
  }, 60000);

  test('more creates at once than the pool has connections all finish: nothing inside the transaction waits for the pool', async () => {
    const t0 = Date.now();
    const out = await Promise.all(Array.from({ length: 24 }, (_, i) => create('Par ' + i)));       // the pool holds 8
    const tally = {};
    for (const r of out) tally[r.status] = (tally[r.status] || 0) + 1;
    expect(tally).toEqual({ 200: 10, 409: 14 });
    expect(Date.now() - t0).toBeLessThan(15000);
    const [c] = await q("SELECT COUNT(*) AS n, COUNT(DISTINCT username) AS names, COUNT(DISTINCT user) AS ids FROM users WHERE user_type = 2");
    expect([Number(c.n), Number(c.names), Number(c.ids)]).toEqual([10, 10, 10]);
    expect((await q('SELECT COUNT(*) AS n FROM users u LEFT JOIN user_secrets s ON s.user = u.user WHERE u.user_type = 2 AND s.user IS NULL'))[0].n).toBe(0);
    // and the same crowd of enables, renames and creates
    await q("UPDATE users SET user_auth = 'disabled' WHERE user_type = 2");
    const ids = (await q('SELECT user FROM users WHERE user_type = 2 ORDER BY user')).map((r) => r.user);
    const t1 = Date.now();
    const mixed = await Promise.all([
      ...ids.map((id) => send('POST', `/api/admin/users/${id}/enable`)),
      ...ids.map((id, i) => send('PATCH', `/api/admin/users/${id}`, { user_name: 'Ren ' + i })),
      ...[0, 1, 2, 3].map((i) => create('Late ' + i)),
    ]);
    expect(mixed.filter((r) => r.status >= 500)).toEqual([]);
    expect(Date.now() - t1).toBeLessThan(15000);
    expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_type = 2 AND user_auth <> 'disabled'"))[0].n).toBeLessThanOrEqual(10);
  }, 60000);

  // The three ways the reviewer made two active users with one name.
  const activeNamed = async (name) => (await q("SELECT user, user_type FROM users WHERE user_name = ? AND user_auth LIKE 'authorized%' ORDER BY user", [name]));

  test('(a) a person is disabled, an AI user takes their name, the person is not enabled until it is renamed or disabled', async () => {
    expect((await send('POST', '/api/admin/users/7/disable')).status).toBe(200);
    const taken = await create('Made Up Seven', true);
    expect(taken.status).toBe(200);
    const holds = `An AI user is using this name: "Made Up Seven" (user ${taken.json.user}). Rename or disable it first.`;
    expect(await send('POST', '/api/admin/users/7/enable')).toEqual({ status: 409, json: { status: 'error', message: holds } });
    expect(await send('PATCH', '/api/admin/users/7', { user_auth: 'authorized' })).toEqual({ status: 409, json: { status: 'error', message: holds } });
    expect(await activeNamed('Made Up Seven')).toEqual([{ user: taken.json.user, user_type: 2 }]);
    // another person cannot be renamed to it or made with it either
    expect((await send('PATCH', `/api/admin/users/${SU}`, { user_real_name: 'made up seven' })).json.message).toBe(holds);
    expect((await send('POST', '/api/admin/users', { username: 'new', user_fname: 'Made', user_lname: 'Up Seven', user_initials: 'MU' })).json.message).toBe(holds);
    expect((await q("SELECT COUNT(*) AS n FROM users WHERE username = 'new'"))[0].n).toBe(0);
    // renamed: the person comes back
    expect((await send('PATCH', `/api/admin/users/${taken.json.user}`, { user_name: 'Helper' })).status).toBe(200);
    expect((await send('POST', '/api/admin/users/7/enable')).status).toBe(200);
    expect((await activeNamed('Made Up Seven')).map((u) => u.user)).toEqual([7]);
  });

  test('(b) an AI user is disabled, another takes its name, the first is not enabled; five such enables at once enable none', async () => {
    const x = (await create('Twin')).json.user;
    expect((await send('POST', `/api/admin/users/${x}/disable`)).status).toBe(200);
    const y = (await create('twin')).json.user;
    const message = `This AI user's name, "Twin", is now another active user's (user ${y}). Rename it first.`;
    expect(await send('POST', `/api/admin/users/${x}/enable`)).toEqual({ status: 409, json: { status: 'error', message } });
    expect(await send('PATCH', `/api/admin/users/${x}`, { user_auth: 'authorized' })).toEqual({ status: 409, json: { status: 'error', message } });
    const out = await Promise.all([1, 2, 3, 4, 5].map(() => send('POST', `/api/admin/users/${x}/enable`)));
    expect(out.map((r) => r.status)).toEqual([409, 409, 409, 409, 409]);
    expect((await activeNamed('twin')).map((u) => u.user)).toEqual([y]);
    expect((await send('PATCH', `/api/admin/users/${x}`, { user_auth: 'authorized', user_name: 'Twin Two' })).status).toBe(200);
  });

  test('(c) a rename racing two creates of the same name: one active user has it afterwards', async () => {
    for (let round = 0; round < 4; round++) {
      await q('DELETE FROM users WHERE user_type = 2');
      const e = (await create('Old Name')).json.user;
      const out = await Promise.all([send('PATCH', `/api/admin/users/${e}`, { user_name: 'Race Name' }), create('Race Name'), create('race name')]);
      expect(out.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(await activeNamed('Race Name')).toHaveLength(1);
    }
    // a person renamed to it at the same moment as the create that takes it: never both
    for (let round = 0; round < 4; round++) {
      await q('DELETE FROM users WHERE user_type = 2');
      await q("UPDATE users SET user_name = 'Made Up Seven' WHERE user = 7");
      const out = await Promise.all([send('PATCH', '/api/admin/users/7', { user_name: 'Both Want' }), create('Both Want')]);
      expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await activeNamed('Both Want')).toHaveLength(1);
    }
  }, 60000);

  test('an AI user\'s roles, username and derived names are not an edit\'s to make, on the engine', async () => {
    const made = (await create('Helper')).json.user;
    const before = (await q('SELECT * FROM users WHERE user = ?', [made]))[0];
    for (const body of [{ roles: '' }, { roles: 'automation' }, { roles: ['staff'] }, { username: 'stuart-clone' }, { user_real_name: 'Made Up Seven' }, { user_fname: 'Made', user_lname: 'Up Seven' }, { user_initials: 'MU' }]) {
      expect([body, (await send('PATCH', `/api/admin/users/${made}`, body)).status]).toEqual([body, 400]);
    }
    expect((await q('SELECT * FROM users WHERE user = ?', [made]))[0]).toEqual(before);
  });

  test('the cap: with nine active and four disabled, three creates at once make one; the rest are told why; enabling one is refused', async () => {
    for (let i = 0; i < 9; i++) await ai(40 + i, 'Active ' + i);
    for (let i = 0; i < 4; i++) await ai(60 + i, 'Off ' + i, { user_auth: 'disabled' });
    const out = await Promise.all(['X', 'Y', 'Z'].map((x) => create('Helper ' + x)));
    expect(out.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(out.filter((r) => r.status === 409).map((r) => r.json.message)).toEqual([CAP, CAP]);
    expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_type = 2 AND user_auth <> 'disabled'"))[0].n).toBe(10);
    // enable, by the button and by the edit
    expect(await send('POST', '/api/admin/users/60/enable')).toEqual({ status: 409, json: { status: 'error', message: CAP } });
    expect(await send('PATCH', '/api/admin/users/60', { user_auth: 'authorized' })).toEqual({ status: 409, json: { status: 'error', message: CAP } });
    expect((await q('SELECT user_auth FROM users WHERE user = 60'))[0].user_auth).toBe('disabled');
    // one disabled: one may be enabled, and a person is never counted
    expect((await send('POST', '/api/admin/users/40/disable')).status).toBe(200);
    expect((await send('POST', '/api/admin/users/60/enable')).json).toEqual({ status: 'success', user: 60, message: 'AI user enabled' });
    await person(90, 'Made Up Ninety', { user_auth: 'disabled' });
    expect((await send('POST', '/api/admin/users/90/enable')).status).toBe(200);
  });

  test('the id: with the counter at 127 one more is made, the next is a 409; the engine\'s own error past the end is one the route reads as that', async () => {
    await q('ALTER TABLE users AUTO_INCREMENT = 127');
    const last = await create('Last Helper');
    expect([last.status, last.json.user]).toEqual([200, 127]);
    const none = await create('One Too Many');
    expect(none).toEqual({ status: 409, json: { status: 'error', message: NO_ID } });
    expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_name = 'One Too Many'"))[0].n).toBe(0);
    // what the engine itself says to an insert past the end
    let errno = null;
    try { await person(undefined, 'Raw Insert', { username: 'raw' }); } catch (e) { errno = e.errno; }
    expect([1062, 1467]).toContain(errno);
    expect((await q('SELECT MAX(user) AS m, COUNT(*) AS n FROM users WHERE user > 127 OR user < 0'))[0].n).toBe(0);
  });

  test('disable on a row with no password and no connection, then enable: neither stores a password', async () => {
    const made = (await create('Helper', true)).json.user;
    const EMPTY = [{ user: made, password_hash: null, reset_token: null, reset_expires: null }];
    expect(await q('SELECT * FROM user_secrets WHERE user = ?', [made])).toEqual(EMPTY);
    const off = await send('POST', `/api/admin/users/${made}/disable`);
    expect(off.status).toBe(200);
    expect((await q('SELECT user_auth, password_version FROM users WHERE user = ?', [made]))[0]).toEqual({ user_auth: 'disabled', password_version: 1 });
    expect(await q('SELECT * FROM user_secrets WHERE user = ?', [made])).toEqual(EMPTY);
    const on = await send('POST', `/api/admin/users/${made}/enable`);
    expect(on.json).toEqual({ status: 'success', user: made, message: 'AI user enabled' });
    expect((await q('SELECT password_hash FROM user_secrets WHERE user = ?', [made]))[0].password_hash).toBeNull();
    // and a password is still refused by the route and by lib/userSecrets.js
    const pw = await send('POST', `/api/admin/users/${made}/set-password`, { password: 'a made-up password' });
    expect([pw.status, pw.json.message]).toEqual([400, 'An AI user cannot have a password']);
    expect((await q('SELECT password_hash FROM user_secrets WHERE user = ?', [made]))[0].password_hash).toBeNull();
  });

  test('the edit: a changed name with its derived columns; RingCentral and a calendar refused; the open-task count by status', async () => {
    const made = (await create('Helper', true)).json.user;
    const r = await send('PATCH', `/api/admin/users/${made}`, { user_name: 'Filing Desk', ai_as_staff: true });
    expect(r.json).toEqual({ status: 'success', user: made, updated: ['user_name', 'ai_as_staff', 'user_fname', 'user_real_name', 'user_initials'] });
    expect((await q('SELECT user_name, user_fname, user_real_name, user_initials, user_lname, username, ai_as_staff FROM users WHERE user = ?', [made]))[0])
      .toEqual({ user_name: 'Filing Desk', user_fname: 'Filing Desk', user_real_name: 'Filing Desk', user_initials: 'FD', user_lname: '', username: 'ai-1', ai_as_staff: 1 });
    expect((await send('PATCH', `/api/admin/users/${made}`, { user_name: 'made up seven' })).status).toBe(409);
    expect((await send('PATCH', `/api/admin/users/${made}`, { ringcentral: 1 })).json.message).toBe('An AI user cannot have RingCentral');
    expect((await send('PATCH', `/api/admin/users/${made}`, { user_gcal_id: 'made-up@group.calendar.example.test' })).json.message).toBe('An AI user cannot have a calendar');
    expect((await q('SELECT ringcentral, user_gcal_id FROM users WHERE user = ?', [made]))[0]).toEqual({ ringcentral: 0, user_gcal_id: null });
    // five tasks it holds, three of them open; one open task of somebody else
    const task = (to, status) => q(`INSERT INTO tasks (task_from, task_to, task_title, task_desc, task_status, task_date, task_link) VALUES (?, ?, 'A made-up task', '', ?, NOW(), '')`, [SU, to, status]);
    for (const s of ['Pending', 'Due Today', 'Overdue', 'Completed', 'Deleted']) await task(made, s);
    await task(7, 'Pending');
    const offR = await send('PATCH', `/api/admin/users/${made}`, { user_name: 'Filing Desk', ai_as_staff: false });
    expect(offR.json).toEqual({ status: 'success', user: made, updated: ['user_name', 'ai_as_staff'], open_tasks: 3 });
    // already off: no count
    expect('open_tasks' in (await send('PATCH', `/api/admin/users/${made}`, { ai_as_staff: false })).json).toBe(false);
    // a disabled user's name is free to an edit too, as it is to a create
    await person(19, 'Old Clerk', { user_auth: 'disabled' });
    expect((await send('PATCH', `/api/admin/users/${made}`, { user_name: 'old clerk' })).status).toBe(200);
    expect((await q('SELECT user_name, user_initials FROM users WHERE user = ?', [made]))[0]).toEqual({ user_name: 'old clerk', user_initials: 'OC' });
  });

  // ── second review ──────────────────────────────────────────────────────────

  test('an AI user read as active, then disabled and its place taken: the edit that re-enables it is judged on the locked row (the cap holds)', async () => {
    for (let i = 0; i < 10; i++) await ai(40 + i, 'Act ' + i);
    const held = holdAfter(PATCH_READ);
    const p = send('PATCH', '/api/admin/users/40', { user_auth: 'authorized' });
    await within(10000, held.reached, 'the first read');
    expect((await send('POST', '/api/admin/users/40/disable')).status).toBe(200);
    expect((await create('Taker')).status).toBe(200);
    held.release();
    const r = await within(15000, p, 'the edit');
    expect([r.status, r.json.message]).toEqual([409, CAP]);
    expect((await q("SELECT COUNT(*) AS n FROM users WHERE user_type = 2 AND user_auth <> 'disabled'"))[0].n).toBe(10);
    expect((await q('SELECT user_auth FROM users WHERE user = 40'))[0].user_auth).toBe('disabled');
  }, 60000);

  test('a person read as active, then disabled and their name taken by an AI user: the edit that re-enables them is refused', async () => {
    const held = holdAfter(PATCH_READ);
    const p = send('PATCH', '/api/admin/users/7', { user_auth: 'authorized' });
    await within(10000, held.reached, 'the first read');
    expect((await send('POST', '/api/admin/users/7/disable')).status).toBe(200);
    const made = await create('Made Up Seven');
    expect(made.status).toBe(200);
    held.release();
    const r = await within(15000, p, 'the edit');
    expect([r.status, r.json.message]).toEqual([409, `An AI user is using this name: "Made Up Seven" (user ${made.json.user}). Rename or disable it first.`]);
    expect(await clashes()).toEqual([]);
  }, 60000);

  test('a username is one row\'s: a person\'s create of ai-1 racing an AI user\'s; two creates of one username; two edits to one username', async () => {
    const dup = () => q('SELECT username, COUNT(*) AS n FROM users GROUP BY username HAVING n > 1');
    for (let round = 0; round < 4; round++) {
      await q('DELETE FROM users WHERE user >= 30');
      const out = await within(30000, Promise.all([
        send('POST', '/api/admin/users', { username: 'AI-1', user_fname: 'New', user_lname: 'Person', user_initials: 'NP' }), create('Helper'),
        send('POST', '/api/admin/users', { username: 'twice', user_fname: 'One', user_lname: 'Of', user_initials: 'OO' }),
        send('POST', '/api/admin/users', { username: 'Twice', user_fname: 'Two', user_lname: 'Of', user_initials: 'TO' }),
      ]), 'the creates');
      expect(await dup()).toEqual([]);
      // the AI user is always made (it takes ai-2 when the person holds ai-1); the person is made, or told the username is taken
      expect(out[1].status).toBe(200);
      expect([[200, 'ai-2'], [409, 'ai-1']]).toContainEqual([out[0].status, out[1].json.username]);
      expect([out[2].status, out[3].status].sort()).toEqual([200, 409]);
      expect(out.slice(2).find((r) => r.status === 409).json.message).toMatch(/^Username "[Tt]wice" already exists$/);
      await person(8, 'Made Up Eight'); await person(9, 'Made Up Nine');
      const edits = await within(30000, Promise.all([send('PATCH', '/api/admin/users/8', { username: 'wanted' }), send('PATCH', '/api/admin/users/9', { username: 'WANTED' })]), 'the edits');
      expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await dup()).toEqual([]);
      await q('DELETE FROM users WHERE user IN (8, 9)');
    }
  }, 120000);

  test('the own-profile form: a person does not take an active AI user\'s name; afterwards the admin can still edit and enable both rows', async () => {
    await q("UPDATE users SET email = 'u7@home.example.test', user_fname = 'Made', user_lname = 'Seven', user_name = 'Made Seven' WHERE user = 7");
    const made = await create('Helper Bot');
    const before = await q('SELECT * FROM users WHERE user = 7');
    expect(await profile(7, { user_fname: 'Helper', user_lname: 'Bot' })).toEqual({ status: 409, json: { error: 'An AI user is using this name. Ask an admin to rename or disable it first.' } });
    expect(await profile(7, { user_fname: 'helper', user_lname: 'B\u00f8t' })).toMatchObject({ status: 409 });
    expect(await q('SELECT * FROM users WHERE user = 7')).toEqual(before);
    expect(await clashes()).toEqual([]);
    // an unchanged save, and another name, go through as they always did
    expect((await profile(7, { user_fname: 'Made', user_lname: 'Seven', phone: '3135550100' })).status).toBe(200);
    const r = await profile(7, { user_fname: 'Maid', user_lname: 'Seven' });
    expect([r.status, r.json.user.user_name, r.json.user.user_initials]).toEqual([200, 'Maid Seven', 'MS']);
    expect((await send('PATCH', '/api/admin/users/7', { allow_sms: 0, user_auth: 'authorized', user_name: 'Maid Seven' })).status).toBe(200);
    expect((await send('POST', `/api/admin/users/${made.json.user}/disable`)).status).toBe(200);
    expect((await send('POST', `/api/admin/users/${made.json.user}/enable`)).status).toBe(200);
    // with the AI user disabled the name is free
    expect((await send('POST', `/api/admin/users/${made.json.user}/disable`)).status).toBe(200);
    expect((await profile(7, { user_fname: 'Helper', user_lname: 'Bot' })).status).toBe(200);
    expect((await send('POST', `/api/admin/users/${made.json.user}/enable`)).status).toBe(409);
  }, 60000);

  test('the own-profile form racing an AI user\'s create of the same name, and its username racing a create: one wins', async () => {
    for (let round = 0; round < 4; round++) {
      await q('DELETE FROM users WHERE user >= 30');
      await q("UPDATE users SET email = 'u7@home.example.test', username = 'u7', user_fname = 'Made', user_lname = 'Seven', user_name = 'Made Seven' WHERE user = 7");
      const out = await within(30000, Promise.all([profile(7, { user_fname: 'Race', user_lname: 'Name' }), create('Race Name')]), 'the race');
      expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await clashes()).toEqual([]);
      await q('DELETE FROM users WHERE user >= 30');
      const names = await within(30000, Promise.all([profile(7, { username: 'ai-1', user_fname: 'Made', user_lname: 'Seven' }), create('Helper')]), 'the usernames');
      expect(names[1].status).toBe(200);
      expect([[200, 'ai-2'], [409, 'ai-1']]).toContainEqual([names[0].status, names[1].json.username]);
      expect(await q('SELECT username, COUNT(*) AS n FROM users GROUP BY username HAVING n > 1')).toEqual([]);
    }
  }, 120000);

  test('a users row locked elsewhere: every writer that needs the lock answers 503 in about five seconds, nothing is written, and no pooled connection keeps the short wait', async () => {
    await q("UPDATE users SET email = 'u7@home.example.test' WHERE user = 7");
    await ai(40, 'Helper', { user_auth: 'disabled' });
    await person(8, 'Made Up Eight', { user_auth: 'disabled' });
    const [{ g: serverWait }] = await q('SELECT @@GLOBAL.innodb_lock_wait_timeout AS g');
    expect(serverWait).toBeGreaterThan(5);                       // else this proves nothing
    const before = JSON.stringify(await q('SELECT * FROM users ORDER BY user'));
    const other = await mysql.createConnection(TWIN.config);
    try {
      await other.beginTransaction();
      await other.query('UPDATE users SET phone = phone WHERE user = 0');
      const t0 = Date.now();
      const out = await within(20000, Promise.all([
        create('Waiter'), send('POST', '/api/admin/users', { username: 'waits', user_fname: 'Wa', user_lname: 'Its', user_initials: 'WI' }),
        send('POST', '/api/admin/users/40/enable'), send('PATCH', '/api/admin/users/8', { user_auth: 'authorized' }), send('PATCH', '/api/admin/users/7', { user_name: 'Waits' }),
        profile(7, { user_fname: 'Wa', user_lname: 'Its' }),
      ]), 'the six writers');
      const ms = Date.now() - t0;
      expect(out.map((r) => r.status)).toEqual([503, 503, 503, 503, 503, 503]);
      expect(out.slice(0, 5).every((r) => r.json.message === BUSY)).toBe(true);
      expect(out[5].json).toEqual({ error: BUSY });
      expect(ms).toBeGreaterThan(4000);
      expect(ms).toBeLessThan(15000);
    } finally {
      await other.rollback(); await other.end();
    }
    expect(JSON.stringify(await q('SELECT * FROM users ORDER BY user'))).toBe(before);
    // and the same requests go through once the row is free
    expect((await send('POST', '/api/admin/users/40/enable')).status).toBe(200);
    expect((await create('Waiter')).status).toBe(200);
    // every pooled connection is back on the server's own wait, after refusals and after successes
    const conns = await Promise.all(Array.from({ length: 8 }, () => pool.getConnection()));
    try {
      const waits = await Promise.all(conns.map(async (c) => (await c.query('SELECT @@SESSION.innodb_lock_wait_timeout AS s'))[0][0].s));
      expect(waits).toEqual(Array(8).fill(serverWait));
    } finally { conns.forEach((c) => c.release()); }
  }, 90000);

  test('the alert: one row a day for each (site, user, holder or sender), whatever the number of refusals', async () => {
    await ai(20, 'Hidden Helper');
    await ai(21, 'Hidden Helper Two');
    const today = new Date().toISOString().slice(0, 10);
    const refuse = async (over, internal) => { try { await taskService.createTask(pool, { from: 0, to: 20, title: 'A made-up task', ...over }, internal); return null; } catch (e) { return [e.status, e.message]; } };
    for (let i = 0; i < 4; i++) expect(await refuse({ source: 'intake_name_review' })).toEqual([400, 'That user cannot be given tasks.']);
    let rows = await q('SELECT source, kind, group_key, severity, title, ref_table, ref_id, dedup_key FROM system_alerts ORDER BY id');
    expect(rows).toEqual([{
      source: 'app', kind: 'task_hidden_ai_user', group_key: 'task_hidden_ai_user:intake_name_review:20', severity: 'error',
      title: 'Task not created: user 20 is an AI user that is not shown as staff', ref_table: 'users', ref_id: 20,
      dedup_key: `task_hidden_ai_user:intake_name_review:20:holder:${today}`,
    }]);
    expect(await q('SELECT group_key, occurrence_count FROM alert_state')).toEqual([{ group_key: 'task_hidden_ai_user:intake_name_review:20', occurrence_count: 1 }]);
    // someone acting is told by the refusal itself: no row, whatever the task says it is; only the event service's own word makes it a reminder (below)
    expect(await refuse({ actor: 7, source: 'consent' })).toEqual([400, 'That user cannot be given tasks.']);
    expect(await refuse({ actor: 7 })).toEqual([400, 'That user cannot be given tasks.']);
    expect(await refuse({ actor: 7, to: 7, from: 20, source: 'consent' })).toEqual([400, 'That user cannot be the sender of a task.']);
    expect(await refuse({ actor: 7, link_type: 'event', link_id: '5', source: 'event_reminder' })).toEqual([400, 'That user cannot be given tasks.']);
    expect((await q('SELECT COUNT(*) AS n FROM system_alerts'))[0].n).toBe(1);
    // another site, another user, the sender: one row each
    await refuse({ source: 'consent' });
    await refuse({ source: 'consent' });
    await refuse({ source: 'intake_name_review', to: 21 });
    await refuse({ actor: 7, link_type: 'event', link_id: '5' }, { eventReminder: true });
    await refuse({ actor: 7, link_type: 'event', link_id: '6' }, { eventReminder: true });
    expect(await refuse({ to: 7, from: 20, source: 'consent' })).toEqual([400, 'That user cannot be the sender of a task.']);
    rows = await q('SELECT dedup_key FROM system_alerts ORDER BY id');
    expect(rows.map((r) => r.dedup_key)).toEqual([
      `task_hidden_ai_user:intake_name_review:20:holder:${today}`, `task_hidden_ai_user:consent:20:holder:${today}`, `task_hidden_ai_user:intake_name_review:21:holder:${today}`,
      `task_hidden_ai_user:event_reminder:20:holder:${today}`, `task_hidden_ai_user:consent:20:sender:${today}`,
    ]);
    // a row left from another day does not hold today's back
    await q('UPDATE system_alerts SET dedup_key = REPLACE(dedup_key, ?, ?) WHERE dedup_key = ?', [today, '2026-01-01', `task_hidden_ai_user:consent:20:holder:${today}`]);
    await refuse({ source: 'consent' });
    expect((await q("SELECT COUNT(*) AS n FROM system_alerts WHERE group_key = 'task_hidden_ai_user:consent:20'"))[0].n).toBe(3);
    // forty spellings of a source by a caller nobody is acting for: one row, filed as a task
    await q('DELETE FROM system_alerts');
    await q('DELETE FROM alert_state');
    for (let i = 0; i < 40; i++) await refuse({ source: 'flood' + i, link_type: 'case', link_id: '<img src=x onerror=alert(1)>' });
    for (let i = 0; i < 40; i++) await refuse({ source: 'same:' + i });
    rows = await q('SELECT group_key, dedup_key, message FROM system_alerts');
    expect(rows.map((r) => [r.group_key, r.dedup_key])).toEqual([['task_hidden_ai_user:task:20', `task_hidden_ai_user:task:20:holder:${today}`]]);
    expect(rows[0].message).not.toMatch(/flood|img|onerror/);
    // no task was made
    expect((await q('SELECT COUNT(*) AS n FROM tasks'))[0].n).toBe(0);
  });
});
