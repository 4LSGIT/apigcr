// Real-engine twin for the Code dialog's single-row audit lifecycle, and for a
// SEALED run (snippet box S1): who may open one (the stored users row) and
// which stored row makes a tagged request's run live for lib/codeRunGate.js
// (whose run, sealed, not finished, not expired, not under View-as) — the real
// gate and the real staff gate in front of a real route, on real rows. Never
// points at the dev machine's production proxy (127.0.0.1:3306).
// YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3389/yc_code_box_test node node_modules/jest/bin/jest.js tests/codeBox.mysql.test.js --runInBand
'use strict';

process.env.JWT_SECRET = 'code-box-mysql-test-secret';
process.env.JWT_VERSION = '1';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/api.codeBox');
const usersRouter = require('../routes/api.users');
const gate = require('../lib/codeRunGate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[codeBox.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const d = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

d('Code audit outcomes on real MySQL', () => {
  let pool, server, base;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const auth = (id = 2, target) => jwt.sign({
    sub: target || id, username: 'staff' + (target || id), user_type: 1,
    user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1,
    ...(target ? { view_as: true, view_as_mode: 'readonly', act: { sub: String(id), username: 'staff' + id } } : {}),
  }, process.env.JWT_SECRET, { expiresIn: '1h' });
  async function post(url, body, actor = 2, target) {
    const res = await fetch(base + url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth(actor, target) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  const start = (actor, target) => post('/api/code-box/runs', { code: 'return 42;' }, actor, target);
  const finish = (id, actor, target, status = 'success') => post('/api/code-box/runs/' + id + '/finish',
    { status, duration_ms: 23 }, actor, target);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 3, timezone: 'Z' });
    const schema = fs.readFileSync(path.join(__dirname, '../ref/database.sql'), 'utf8');
    for (const table of ['admin_audit_log', 'jwt_api_audit_log', 'users']) {
      await q('DROP TABLE IF EXISTS `' + table + '`');
      const ddl = schema.match(new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\) ENGINE[^;]+;'))[0];
      const id = table === 'users' ? '`user` tinyint NOT NULL,' : '`id` bigint NOT NULL,';
      expect(ddl.split(id)).toHaveLength(2);
      await q(ddl.replace(id, table === 'users' ? '`user` tinyint NOT NULL PRIMARY KEY,' : '`id` bigint NOT NULL AUTO_INCREMENT PRIMARY KEY,'));
    }
    // 6 and 8: superusers. 2: plain staff. 7: a superuser's roles on a disabled account.
    for (const [user, user_auth, roles] of [[2, 'authorized', 'staff'], [6, 'authorized', 'it,staff,su'], [7, 'disabled', 'staff,su'], [8, 'authorized', 'su']]) {
      await q('INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
        [user, 'staff' + user, 'S' + user, 'F', 'L', 'S' + user, user_auth, roles]);
    }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(gate.middleware());          // as server.js mounts it: before every route
    app.use(router);
    app.use(usersRouter);
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = 'http://127.0.0.1:' + server.address().port;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  test.each(['success', 'error'])('%s updates the original receipt once, without changing code or timestamp', async (status) => {
    const begun = await start();
    expect(begun.status).toBe(200);
    const id = begun.body.run_id;
    const [before] = await q('SELECT * FROM admin_audit_log WHERE id = ?', [id]);
    expect(before.status).toBe('run');
    expect((await finish(id, 2, undefined, status)).status).toBe(200);
    expect((await finish(id, 2, undefined, status === 'success' ? 'error' : 'success')).status).toBe(404);
    const [after] = await q('SELECT * FROM admin_audit_log WHERE id = ?', [id]);
    expect(after).toMatchObject({ status, duration_ms: 23, details: { code: 'return 42;' }, created_at: before.created_at });
    expect(after.details).toEqual(before.details);
  });

  test('SQL isolates real actor, effective user, tool and row id', async () => {
    const a = (await start(2)).body.run_id;
    const b = (await start(3)).body.run_id;
    expect((await finish(a, 3)).status).toBe(404);
    expect((await finish(a, 2, 4)).status).toBe(404);
    await q("UPDATE admin_audit_log SET tool = 'api_tester' WHERE id = ?", [a]);
    expect((await finish(a, 2)).status).toBe(404);
    expect((await finish(b, 3)).status).toBe(200);
    expect((await q('SELECT status FROM admin_audit_log WHERE id = ?', [a]))[0].status).toBe('run');

    const v = (await start(2, 4)).body.run_id;
    expect((await finish(v, 2)).status).toBe(404);
    expect((await finish(v, 3, 4)).status).toBe(404);
    expect((await finish(v, 2, 5)).status).toBe(404);
    expect((await finish(v, 2, 4, 'error')).status).toBe(200);
    const [row] = await q('SELECT * FROM admin_audit_log WHERE id = ?', [v]);
    expect(row).toMatchObject({ user_id: 2, status: 'error', details: { target_user_id: 4 } });
  });

  // ── sealed runs ───────────────────────────────────────────────────────
  const sealed = (actor) => post('/api/code-box/runs', { code: 'return 42;', mode: 'sealed' }, actor);
  /** GET /api/users/me (a staff route behind jwtOrApiKey) as `actor`, tagged with run `id`. */
  async function tagged(id, actor) {
    const res = await fetch(base + '/api/users/me', { headers: { Authorization: 'Bearer ' + auth(actor), 'X-YC-Code-Run': String(id) } });
    const body = await res.json();
    return res.status === 200 ? { status: 200, user: body.user && body.user.user } : { status: res.status, body };
  }
  const NOT_LIVE = { status: 403, body: { error: gate.NOT_A_RUN, code: 'code_run_refused', rule: 'run' } };
  const settle = () => new Promise((r) => setTimeout(r, 150));   // the request log insert is fire-and-forget

  test('who may open a sealed run is the stored row: su and enabled; the row records the mode', async () => {
    const before = (await q('SELECT COUNT(*) AS n FROM admin_audit_log'))[0].n;
    for (const actor of [2, 7, 9]) {            // plain staff · su on a disabled account · no such user
      expect([actor, await sealed(actor)]).toEqual([actor, { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } }]);
    }
    expect((await q('SELECT COUNT(*) AS n FROM admin_audit_log'))[0].n).toBe(before);
    const r = await sealed(6);
    expect(r).toEqual({ status: 200, body: { status: 'success', run_id: expect.any(Number), mode: 'sealed', lifetime_s: 1800 } });
    const [row] = await q('SELECT * FROM admin_audit_log WHERE id = ?', [r.body.run_id]);
    expect(row).toMatchObject({ tool: 'code_box', user_id: 6, status: 'run', details: { code: 'return 42;', mode: 'sealed' } });
    expect((await sealed(8)).status).toBe(200);  // roles 'su' alone
  });

  test('a live sealed run of yours lets a tagged call through; every other row does not', async () => {
    const mine = (await sealed(6)).body.run_id;
    const theirs = (await sealed(8)).body.run_id;
    const page = (await post('/api/code-box/runs', { code: 'return 42;' }, 6)).body.run_id;
    expect(await tagged(mine, 6)).toEqual({ status: 200, user: 6 });
    expect(await tagged(theirs, 6)).toEqual(NOT_LIVE);          // another person's run
    expect(await tagged(mine, 8)).toEqual(NOT_LIVE);
    expect(await tagged(mine, 2)).toEqual(NOT_LIVE);
    expect(await tagged(page, 6)).toEqual(NOT_LIVE);            // your own page-mode run
    expect(await tagged(mine + 100000, 6)).toEqual(NOT_LIVE);   // no such row
    expect(await tagged(theirs, 8)).toEqual({ status: 200, user: 8 });
  });

  test('the mode is the exact stored word; another tool\'s row, or a row made under View-as, is not a run', async () => {
    const id = (await sealed(6)).body.run_id;
    expect((await tagged(id, 6)).status).toBe(200);
    for (const details of [
      { code: 'x', mode: 'SEALED' }, { code: 'x', mode: 'sealed ' }, { code: 'x', mode: ['sealed'] }, { code: 'x', mode: { sealed: 1 } },
      { code: 'x', mode: true }, { code: 'x', mode: null }, { code: 'x' }, { code: 'x', Mode: 'sealed' },
      { code: 'x', mode: 'sealed', target_user_id: 6 }, { code: 'x', mode: 'sealed', target_user_id: 2 }, { code: 'x', mode: 'sealed', target_user_id: null },
    ]) {
      await q('UPDATE admin_audit_log SET details = ? WHERE id = ?', [JSON.stringify(details), id]);
      expect([JSON.stringify(details), await tagged(id, 6)]).toEqual([JSON.stringify(details), NOT_LIVE]);
    }
    await q('UPDATE admin_audit_log SET details = NULL WHERE id = ?', [id]);
    expect(await tagged(id, 6)).toEqual(NOT_LIVE);
    await q('UPDATE admin_audit_log SET details = ? WHERE id = ?', [JSON.stringify({ mode: 'sealed', code: 'x' }), id]);
    expect((await tagged(id, 6)).status).toBe(200);
    await q("UPDATE admin_audit_log SET tool = 'api_tester' WHERE id = ?", [id]);
    expect(await tagged(id, 6)).toEqual(NOT_LIVE);
  });

  test.each(['success', 'error'])('a finished run (%s) is over: its tag is refused from then on', async (status) => {
    const id = (await sealed(6)).body.run_id;
    expect((await tagged(id, 6)).status).toBe(200);
    expect((await finish(id, 6, undefined, status)).status).toBe(200);
    expect(await tagged(id, 6)).toEqual(NOT_LIVE);
  });

  test('a run expires ' + gate.RUN_LIFETIME_MIN + ' minutes after it was opened, by the database clock', async () => {
    const id = (await sealed(6)).body.run_id;
    const age = (min, sec) => q('UPDATE admin_audit_log SET created_at = NOW() - INTERVAL ? MINUTE - INTERVAL ? SECOND WHERE id = ?', [min, sec, id]);
    await age(gate.RUN_LIFETIME_MIN - 1, 0);
    expect((await tagged(id, 6)).status).toBe(200);
    await age(gate.RUN_LIFETIME_MIN, 5);
    expect(await tagged(id, 6)).toEqual(NOT_LIVE);
    await age(24 * 60, 0);
    expect(await tagged(id, 6)).toEqual(NOT_LIVE);
    await age(0, 0);
    expect((await tagged(id, 6)).status).toBe(200);
    // the session time zone does not move the window (the column is a TIMESTAMP)
    const conn = await pool.getConnection();
    try {
      await conn.query("SET time_zone = '-11:00'");
      expect(await gate.isLiveSealedRun(conn, id, 6)).toBe(true);
      await conn.query('UPDATE admin_audit_log SET created_at = NOW() - INTERVAL ? MINUTE WHERE id = ?', [gate.RUN_LIFETIME_MIN + 1, id]);
      expect(await gate.isLiveSealedRun(conn, id, 6)).toBe(false);
    } finally {
      await conn.query("SET time_zone = '+00:00'");
      conn.release();
    }
  });

  test('when the run was opened reaches the gate as a whole number of seconds, the same in any session time zone; a step-up from before it is taken off the call', async () => {
    const id = (await sealed(6)).body.run_id;
    await q('UPDATE admin_audit_log SET created_at = NOW() - INTERVAL 90 SECOND WHERE id = ?', [id]);
    const [{ t: opened }] = await q('SELECT UNIX_TIMESTAMP(created_at) AS t FROM admin_audit_log WHERE id = ?', [id]);
    const live = await gate.liveSealedRun(pool, id, 6);
    expect(live).toEqual({ id, openedAt: Number(opened) });
    expect(typeof live.openedAt).toBe('number');
    expect(Number.isInteger(live.openedAt)).toBe(true);
    expect(Math.abs(Math.floor(Date.now() / 1000) - 90 - live.openedAt)).toBeLessThan(30);   // this machine's clock and the engine's
    const conn = await pool.getConnection();
    try {
      await conn.query("SET time_zone = '-11:00'");
      expect(await gate.liveSealedRun(conn, id, 6)).toEqual(live);
    } finally {
      await conn.query("SET time_zone = '+00:00'");
      conn.release();
    }
    expect(await gate.liveSealedRun(pool, id, 8)).toBe(null);
    // judge on the real row: an elevation issued a second before the row is dropped, in its second dropped, a second after kept
    const jwt = require('jsonwebtoken');
    const elev = (iat) => jwt.sign({ sub: '6', aud: 'su-elev', pwv: 0, iat }, process.env.JWT_SECRET, { expiresIn: 3600 });
    const res = { status() { return this; }, json() { return this; } };
    const kept = [];
    for (const d of [-1, 0, 1]) {
      const req = { method: 'GET', headers: { 'x-yc-code-run': String(id), 'x-su-elevation': elev(live.openedAt + d) }, _codeRunTag: { id }, db: pool, originalUrl: '/x', socket: {} };
      expect(await gate.judge(req, res, { sub: 6, username: 'su6' }, () => {})).toBe(true);
      kept.push('x-su-elevation' in req.headers);
    }
    expect(kept).toEqual([false, false, true]);
  });

  test('the lookup takes its ids as numbers: text that only starts like the id finds nothing', async () => {
    const id = (await sealed(6)).body.run_id;
    expect(await gate.isLiveSealedRun(pool, id, 6)).toBe(true);
    for (const [run, user] of [[id + 'x', 6], [[id], 6], [id, '6x'], [id, [6]], [null, 6], [id, null], [String(id), 6], [id, '6'], [id + 0.5, 6], [0, 6], [-id, 6]]) {
      expect([JSON.stringify([run, user]), await gate.isLiveSealedRun(pool, run, user)]).toEqual([JSON.stringify([run, user]), false]);
    }
  });

  test('every call of a run is in the request log under the run id — allowed and refused alike', async () => {
    const id = (await sealed(6)).body.run_id;
    await q('DELETE FROM jwt_api_audit_log');
    expect((await tagged(id, 6)).status).toBe(200);
    expect((await tagged(id, 6)).status).toBe(200);
    expect(await tagged(id, 8)).toEqual(NOT_LIVE);
    const never = await fetch(base + '/api/code-box/runs', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth(6), 'X-YC-Code-Run': String(id) }, body: JSON.stringify({ code: '1', mode: 'sealed' }) });
    expect([never.status, await never.json()]).toEqual([403, { error: 'A sealed code run may not call this route.', code: 'code_run_refused', rule: 'code-runs' }]);
    expect((await fetch(base + '/api/users/me', { headers: { Authorization: 'Bearer ' + auth(6) } })).status).toBe(200);   // untagged: not part of the run
    await settle();
    // the documented query (ref/MCP_OAUTH_DESIGN.md, saved snippets)
    const rows = await q(`SELECT method, route, username, auth_status FROM jwt_api_audit_log
       WHERE JSON_UNQUOTE(JSON_EXTRACT(headers, '$."x-yc-code-run"')) = ? ORDER BY id`, [String(id)]);
    expect(rows).toEqual([
      { method: 'GET', route: '/api/users/me', username: 'staff6', auth_status: 'authorized' },
      { method: 'GET', route: '/api/users/me', username: 'staff6', auth_status: 'authorized' },
      { method: 'GET', route: '/api/users/me', username: 'staff8', auth_status: 'code_run_refused' },
      { method: 'POST', route: '/api/code-box/runs', username: null, auth_status: 'code_run_refused' },
    ]);
    expect((await q('SELECT COUNT(*) AS n FROM jwt_api_audit_log'))[0].n).toBe(5);
    // no credential rides in the stored headers
    const [{ headers }] = await q('SELECT headers FROM jwt_api_audit_log ORDER BY id LIMIT 1');
    expect(Object.keys(headers)).not.toContain('authorization');
  });
});
