// tests/codeBoxSnippets.mysql.test.js
//
/**
 * Snippet box S2b on REAL MySQL — the owner's side of a filed snippet
 * (routes/api.codeBox.js over services/mcpSnippets.js; ref/MCP_OAUTH_DESIGN.md
 * §13.3): the real router behind the real staff gate and the real code-run
 * gate (lib/codeRunGate.js middleware, mounted as server.js mounts it), on
 * production DDL from ref/database.sql.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_snip_s2b_test npx jest --runTestsByPath tests/codeBoxSnippets.mysql.test.js --runInBand
 * A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
 * not 3306, a *_test database). This suite DROPS and recreates mcp_snippets,
 * mcp_grants, mcp_tokens, app_settings, users, admin_audit_log and
 * jwt_api_audit_log (no foreign keys, no triggers). It changes no server
 * global and makes no account. Give it a database of its own: it shares table
 * names with tests/mcpSnippetTools.mysql.test.js and tests/codeBox.mysql.test.js.
 *
 * WHAT IS LOCKED
 *   - OWNER ONLY, with ONE 404: another person's snippet, a missing id and
 *     every id that is not a whole number above zero answer the same status
 *     and body, on read, on discard and on run — an array, an object and text
 *     in the run's body included (the engine would read [5] as 5).
 *   - THE SWITCH: mcp_snippets_enabled absent / '0' / 'true' → that 404 on
 *     all three, and no run row.
 *   - NOT RUNNABLE on the engine's own rows: withdrawn; the filing connection
 *     ended, signed out everywhere since (jwt_version), its person
 *     de-authorised, no key left (spent / expired / none) → the read says so
 *     in words, the run is a 409, and no run row is written.
 *   - THE RUN ROW holds the STORED code, byte for byte (\r\n, trailing
 *     spaces, a 4-byte character, quotes), with the snippet id and its
 *     SHA-256 — and a body that also carries `code` is refused. The engine's
 *     own SHA2 of what the row holds equals the snippet's hash.
 *   - Page mode with snippet_id is refused; a non-superuser is refused as S1
 *     refuses, before the snippet is looked at.
 *   - A snippet's run IS a live sealed run for the gate, and that run cannot
 *     read, discard or start a snippet (rule `code-runs`).
 *   - Discard is the owner's, through whichever connection filed it, and
 *     idempotent: the first time is kept.
 *   - version / newer_id on real rows; the table missing → the one 404.
 * Hosts are example.test only; every value is made up.
 */
'use strict';

process.env.JWT_SECRET = 'code-box-snippets-mysql-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/api.codeBox');
const usersRouter = require('../routes/api.users');
const gate = require('../lib/codeRunGate');
const S = require('../services/mcpSnippets');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[codeBoxSnippets.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

/** CREATE + index/auto-increment ALTER blocks for `tables`, line-based (COMMENTs carry ';'). No triggers, no foreign keys. */
function schemaFor(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].match(/^CREATE TABLE `([^`]+)` \($/);
    const a = lines[i].match(/^ALTER TABLE `([^`]+)`$/);
    if ((c && tables.includes(c[1])) || (a && tables.includes(a[1]))) {
      const buf = [];
      for (; i < lines.length; i++) { buf.push(lines[i]); if (c ? /^\) ENGINE=.*;$/.test(lines[i]) : /;$/.test(lines[i])) break; }
      const s = buf.join('\n');
      if (!/ADD CONSTRAINT/.test(s)) out.push(s);
    }
  }
  return out;
}

d('snippet box S2b: the owner reads, discards and runs a filed snippet, on real MySQL', () => {
  let pool, server, base;
  // Every wait here is bounded: a query or a request that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const TABLES = ['mcp_snippets', 'mcp_grants', 'mcp_tokens', 'app_settings', 'users', 'admin_audit_log', 'jwt_api_audit_log', 'system_alerts', 'alert_state'];
  const GRANT = {};
  const SU = 6; const STAFF = 7; const SU2 = 8;       // 6 and 8: superusers. 7: plain staff.
  const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn [c.status, \'é😀\', "\\\\"];  \n';
  const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
  const CONN_GONE = 'The AI connection that filed this snippet is no longer active. It can no longer be run.';
  const DISCARDED = 'This snippet was discarded. It can no longer be run.';

  const auth = (id, extra = {}) => jwt.sign({ sub: id, username: 'staff' + id, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
  async function call(method, url, { actor = SU, body, headers = {}, token } = {}) {
    const res = await bounded(fetch(base + url, { method,
      headers: { Authorization: 'Bearer ' + (token || auth(actor)), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), 15000, `${method} ${url}`);
    let b = null; try { b = await res.json(); } catch (_) { /* no body */ }
    return { status: res.status, body: b };
  }
  const get = (id, o) => call('GET', '/api/code-box/snippets/' + id, o);
  const discard = (id, o) => call('POST', '/api/code-box/snippets/' + id + '/withdraw', { body: {}, ...o });
  const run = (body, o) => call('POST', '/api/code-box/runs', { body, ...o });
  const runs = async () => (await q("SELECT COUNT(*) AS n FROM admin_audit_log WHERE tool = 'code_box'"))[0].n;
  const setting = async (v) => {
    await q("DELETE FROM app_settings WHERE `key` = 'mcp_snippets_enabled'");
    if (v !== undefined) await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_snippets_enabled', ?)", [v]);
  };
  /** File one straight into the table, as services/mcpSnippets.file would. → id */
  const filed = async (userId, grantId, over = {}) => (await S.file(pool, { userId, grantId, clientName: 'Example AI', title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', code: CODE, replaces: null, ...over })).id;
  const row = async (id) => (await q('SELECT * FROM mcp_snippets WHERE id = ?', [id]))[0];
  const keys = async (grantId) => q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha(`made-up-key-of-grant-${grantId}-${Math.random()}`), grantId]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const ddl = schemaFor(TABLES);
    expect(ddl.filter((s) => /^CREATE TABLE/.test(s))).toHaveLength(TABLES.length);   // every table was found in the dump
    for (const s of ddl) await q(s);
    for (const [user, user_auth, roles] of [[SU, 'authorized', 'it,staff,su'], [STAFF, 'authorized - 2fa', 'staff'], [SU2, 'authorized', 'su']]) {
      await q('INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_type, user_auth, ringcentral, roles) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, ?)',
        [user, 'staff' + user, 'S' + user, 'F', 'L', 'S' + user, user_auth, roles]);
    }
    const grant = async (name, userId) => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version)
        VALUES (?, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1)`, [userId]);
      GRANT[name] = r.insertId;
    };
    await grant('su1', SU); await grant('su2', SU); await grant('staff', STAFF); await grant('other', SU2);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(gate.middleware());          // as server.js mounts it: before every route
    app.use(router);
    app.use(usersRouter);
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = 'http://127.0.0.1:' + server.address().port;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) {
      await new Promise((r) => setTimeout(r, 200));   // the request log's inserts are fire-and-forget
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  beforeEach(async () => {
    await q('UPDATE mcp_grants SET revoked_at = NULL, revoked_reason = NULL, jwt_version = 1');
    await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [SU]);
    await q('DELETE FROM mcp_tokens');
    for (const id of Object.values(GRANT)) await keys(id);
    await q('DELETE FROM mcp_snippets');
    await q('DELETE FROM admin_audit_log');
    await q('DELETE FROM system_alerts');
    await q('DELETE FROM alert_state');
    await setting('1');
  });

  // ── owner only, one 404 ────────────────────────────────────────────────────
  test('the owner reads the snippet as the engine holds it: the code byte for byte, its size and hash by the engine\'s own count', async () => {
    const id = await filed(SU, GRANT.su1);
    const r = await get(id);
    expect(r.status).toBe(200);
    const [{ bytes, hash }] = await q('SELECT OCTET_LENGTH(code) AS bytes, SHA2(code, 256) AS hash FROM mcp_snippets WHERE id = ?', [id]);
    expect(r.body).toEqual({ status: 'success', snippet: {
      id, title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', client_name: 'Example AI',
      created_at: expect.stringMatching(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/), version: 1,
      bytes: Buffer.byteLength(CODE, 'utf8'), sha256: sha(CODE), code: CODE, runnable: true, reason: null, withdrawn: false, newer_id: null,
    } });
    expect([Number(bytes), hash]).toEqual([Buffer.byteLength(CODE, 'utf8'), sha(CODE)]);
    expect(Math.abs(Date.parse(r.body.snippet.created_at) - Date.now())).toBeLessThan(120000);   // UTC in, UTC out
  });

  test('ONE answer for everyone else and for every id that is not one: another person\'s, a missing id, ids that are not whole numbers above zero', async () => {
    const mine = await filed(SU, GRANT.su1);
    const theirs = await filed(STAFF, GRANT.staff);
    expect((await get(theirs, { actor: STAFF })).status).toBe(200);
    const answers = [];
    for (const [actor, id] of [[SU, theirs], [SU2, mine], [STAFF, mine], [SU, mine + 1000], [SU, '0'], [SU, '-' + mine], [SU, mine + '.0'], [SU, '0' + mine], [SU, mine + 'x'], [SU, 'x'],
      [SU, '%20' + mine], [SU, mine + '%20'], [SU, '[' + mine + ']'], [SU, '%5B' + mine + '%5D'], [SU, mine + ',' + theirs], [SU, '1e1'], [SU, '99999999999999999999']]) {
      answers.push([actor, String(id), await get(id, { actor })]);
    }
    for (const a of answers) expect(a).toEqual([a[0], a[1], NOT_FOUND]);
    // …and on discard: nothing changes
    for (const [actor, id] of [[SU, theirs], [STAFF, mine], [SU, mine + 1000], [SU, '0'], [SU, mine + 'x'], [SU, '[' + mine + ']']]) {
      expect([actor, String(id), await discard(id, { actor })]).toEqual([actor, String(id), NOT_FOUND]);
    }
    expect((await q('SELECT COUNT(*) AS n FROM mcp_snippets WHERE withdrawn_at IS NOT NULL'))[0].n).toBe(0);
  });

  test('the run\'s snippet_id is a number or nothing: text, an array, an object answer the one 404 — the engine is never handed [id]', async () => {
    const mine = await filed(SU, GRANT.su1);
    const theirs = await filed(STAFF, GRANT.staff);
    // what the engine does with an array where an id belongs: it reads the list as the number
    expect((await q('SELECT COUNT(*) AS n FROM mcp_snippets WHERE id = ?', [[mine]]))[0].n).toBe(1);
    for (const snippet_id of [[mine], String(mine), { id: mine }, [theirs], null, mine + 0.5, 0, -mine, true, theirs, mine + 1000]) {
      expect([JSON.stringify(snippet_id), await run({ snippet_id, mode: 'sealed' })]).toEqual([JSON.stringify(snippet_id), NOT_FOUND]);
    }
    expect(await runs()).toBe(0);
    expect((await run({ snippet_id: mine, mode: 'sealed' })).status).toBe(200);   // the same caller, the plain number: opened
  });

  // ── the switch ─────────────────────────────────────────────────────────────
  test('the setting is a real switch, on the engine\'s own value: absent, 0, true, " 1" → the one 404 on read, discard and run; nothing runs, nothing is discarded', async () => {
    const id = await filed(SU, GRANT.su1);
    for (const v of [undefined, '0', 'true', ' 1', '']) {
      await setting(v);
      expect([v, await get(id)]).toEqual([v, NOT_FOUND]);
      expect([v, await discard(id)]).toEqual([v, NOT_FOUND]);
      expect([v, await run({ snippet_id: id, mode: 'sealed' })]).toEqual([v, NOT_FOUND]);
    }
    expect(await runs()).toBe(0);
    expect((await row(id)).withdrawn_at).toBeNull();
    await setting('1');
    expect((await get(id)).status).toBe(200);
  });

  // ── not runnable ───────────────────────────────────────────────────────────
  test('not runnable NOW, each on the engine\'s own rows: the read says why, the run is refused, and no run row is written', async () => {
    const id = await filed(SU, GRANT.su1);
    const state = async () => { const s = (await get(id)).body.snippet; return [s.runnable, s.reason, s.withdrawn, s.code === CODE]; };
    const refused = async (message) => {
      expect(await run({ snippet_id: id, mode: 'sealed' })).toEqual({ status: 409, body: { status: 'error', code: 'snippet_not_runnable', message } });
      expect(await runs()).toBe(0);
    };
    const runnable = async () => { expect(await state()).toEqual([true, null, false, true]); };
    await runnable();

    await q("UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'user' WHERE id = ?", [GRANT.su1]);   // the person ended the connection
    expect(await state()).toEqual([false, CONN_GONE, false, true]);
    await refused(CONN_GONE);
    await q('UPDATE mcp_grants SET revoked_at = NULL, revoked_reason = NULL WHERE id = ?', [GRANT.su1]);
    await runnable();

    await q('UPDATE mcp_grants SET jwt_version = 0 WHERE id = ?', [GRANT.su1]);                  // signed out everywhere since
    expect(await state()).toEqual([false, CONN_GONE, false, true]);
    await refused(CONN_GONE);
    await q('UPDATE mcp_grants SET jwt_version = 1 WHERE id = ?', [GRANT.su1]);
    await runnable();

    await q('UPDATE mcp_tokens SET spent_at = UTC_TIMESTAMP() WHERE grant_id = ?', [GRANT.su1]);  // its only key is spent
    await refused(CONN_GONE);
    await q('UPDATE mcp_tokens SET spent_at = NULL, expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE grant_id = ?', [GRANT.su1]);   // …expired
    await refused(CONN_GONE);
    await q('DELETE FROM mcp_tokens WHERE grant_id = ?', [GRANT.su1]);                           // …none at all
    expect(await state()).toEqual([false, CONN_GONE, false, true]);
    await refused(CONN_GONE);
    await keys(GRANT.su1);
    await runnable();

    await q('UPDATE mcp_snippets SET grant_id = ? WHERE id = ?', [GRANT.other, id]);             // a grant row that is another person's
    await refused(CONN_GONE);
    await q('UPDATE mcp_snippets SET grant_id = 999999 WHERE id = ?', [id]);                     // no grant row
    await refused(CONN_GONE);
    await q('UPDATE mcp_snippets SET grant_id = ? WHERE id = ?', [GRANT.su1, id]);
    await runnable();

    await q('UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ?', [id]);        // withdrawn (by the connection, or discarded)
    expect(await state()).toEqual([false, DISCARDED, true, true]);
    await refused(DISCARDED);
  });

  test('the person de-authorised: their own token still passes this gate (it reads no row), and the snippet is not runnable', async () => {
    const id = await filed(SU, GRANT.su1);
    await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [SU]);
    const s = (await get(id)).body.snippet;
    expect([s.runnable, s.reason]).toEqual([false, CONN_GONE]);
    // the run is refused one step earlier: a disabled account opens no sealed run at all
    expect(await run({ snippet_id: id, mode: 'sealed' })).toEqual({ status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } });
    expect(await runs()).toBe(0);
  });

  // ── the run ────────────────────────────────────────────────────────────────
  test('the run row holds the STORED code, the snippet id and its hash — and the answer hands back exactly that text', async () => {
    const id = await filed(SU, GRANT.su1);
    const r = await run({ snippet_id: id, mode: 'sealed' });
    expect(r).toEqual({ status: 200, body: { status: 'success', run_id: expect.any(Number), mode: 'sealed', lifetime_s: gate.RUN_LIFETIME_MIN * 60, snippet_id: id, sha256: sha(CODE), code: CODE } });
    const [a] = await q('SELECT * FROM admin_audit_log WHERE id = ?', [r.body.run_id]);
    expect(a).toMatchObject({ tool: 'code_box', user_id: SU, username: 'staff' + SU, status: 'run', route: '/api/code-box/runs', method: 'POST' });
    expect(a.details).toEqual({ code: CODE, mode: 'sealed', snippet_id: id, snippet_sha256: sha(CODE) });
    // by the engine's own reading of the JSON it stored
    const [e] = await q(`SELECT JSON_EXTRACT(details, '$.snippet_id') AS sid, JSON_UNQUOTE(JSON_EXTRACT(details, '$.snippet_sha256')) AS h,
        SHA2(JSON_UNQUOTE(JSON_EXTRACT(details, '$.code')), 256) AS code_hash FROM admin_audit_log WHERE id = ?`, [r.body.run_id]);
    expect([Number(e.sid), e.h, e.code_hash]).toEqual([id, sha(CODE), sha(CODE)]);
    expect((await q('SELECT code_sha256 FROM mcp_snippets WHERE id = ?', [id]))[0].code_sha256).toBe(e.code_hash);
  });

  test('a row whose code no longer matches its stored hash (changed behind the app): 500, nothing runs, no run row — and ONE error alert that names the row and holds no code', async () => {
    const id = await filed(SU, GRANT.su1);
    const ok = await filed(SU, GRANT.su1);
    await q("UPDATE mcp_snippets SET code = CONCAT(code, 'await apiSend(\"/api/secret-marker\");') WHERE id = ?", [id]);
    expect(await run({ snippet_id: id, mode: 'sealed' })).toEqual({ status: 500, body: { status: 'error', message: 'The snippet could not be verified' } });
    expect(await runs()).toBe(0);
    let alerts = [];
    for (let i = 0; i < 40 && !alerts.length; i++) { await new Promise((r) => setTimeout(r, 50)); alerts = await q('SELECT * FROM system_alerts'); }   // fire-and-forget: bounded wait, 2 s
    await new Promise((r) => setTimeout(r, 150));
    alerts = await q('SELECT * FROM system_alerts');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ source: 'app', kind: 'snippet_hash_mismatch', severity: 'error', group_key: 'code_box:snippet_hash_mismatch', ref_table: 'mcp_snippets', ref_id: id });
    expect(alerts[0].message).toContain(`Snippet ${id} (owner user ${SU}, AI connection ${GRANT.su1})`);
    expect(JSON.stringify(alerts[0])).not.toMatch(/apiSend|secret-marker/);
    // the untouched one still runs, and raises nothing
    expect((await run({ snippet_id: ok, mode: 'sealed' })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(await q('SELECT COUNT(*) AS n FROM system_alerts')).toEqual([{ n: 1 }]);
  });

  test('a body that carries `code` beside snippet_id is refused — other text, the same text, an empty one — and nothing is recorded', async () => {
    const id = await filed(SU, GRANT.su1);
    for (const code of ['await apiSend("/api/mail/send", "POST", {});', CODE, '', null, ['x']]) {
      expect(await run({ snippet_id: id, mode: 'sealed', code })).toEqual({ status: 400, body: { status: 'error', message: 'code is not sent with snippet_id: the filed code is what runs' } });
    }
    expect(await runs()).toBe(0);
  });

  test('page mode with snippet_id is refused: a filed snippet never becomes a page-mode run', async () => {
    const id = await filed(SU, GRANT.su1);
    for (const body of [{ snippet_id: id }, { snippet_id: id, mode: 'page' }]) {
      expect(await run(body)).toEqual({ status: 400, body: { status: 'error', message: "A filed snippet runs sealed only: send mode 'sealed'" } });
    }
    expect(await runs()).toBe(0);
  });

  test('a non-superuser is refused as S1 refuses — their own snippet, another\'s, a missing one: the same 403, and they can still READ their own', async () => {
    const own = await filed(STAFF, GRANT.staff);
    const other = await filed(SU, GRANT.su1);
    const refused = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };
    for (const id of [own, other, own + 1000, String(own)]) expect(await run({ snippet_id: id, mode: 'sealed' }, { actor: STAFF })).toEqual(refused);
    expect(await runs()).toBe(0);
    const r = await get(own, { actor: STAFF });
    expect([r.status, r.body.snippet.code, r.body.snippet.runnable]).toEqual([200, CODE, true]);
    // a superuser by the stored row, whatever the token's roles say, runs their own
    expect((await run({ snippet_id: other, mode: 'sealed' })).status).toBe(200);
    // …and never another superuser's
    expect(await run({ snippet_id: other, mode: 'sealed' }, { actor: SU2 })).toEqual(NOT_FOUND);
  });

  test('View-as: the one 404 on read; a connection\'s claim on the token never reaches a snippet', async () => {
    const id = await filed(STAFF, GRANT.staff);
    const viewAs = auth(STAFF, { view_as: true, view_as_mode: 'readonly', act: { sub: String(SU), username: 'staff' + SU } });
    expect(await get(id, { token: viewAs })).toEqual(NOT_FOUND);
    expect((await discard(id, { token: viewAs })).status).toBe(403);          // read-only View-as writes nothing anywhere (the staff gate's own answer)
    expect((await row(id)).withdrawn_at).toBeNull();
    const live = auth(STAFF, { view_as: true, view_as_mode: 'live', act: { sub: String(SU), username: 'staff' + SU } });
    expect(await get(id, { token: live })).toEqual(NOT_FOUND);
    expect((await discard(id, { token: live })).status).not.toBe(200);
    expect((await row(id)).withdrawn_at).toBeNull();
    // a connected AI app's token (it names its grant): never the owner's read, discard or run — for the owner's own snippet too
    const mine = await filed(SU, GRANT.su1);
    for (const [who, sid, g] of [[STAFF, id, GRANT.staff], [SU, mine, GRANT.su1]]) {
      const grantToken = auth(who, { mcp_grant: { id: g, levels: ['read'] } });
      const got = await get(sid, { token: grantToken });
      expect([got.status === 200, JSON.stringify(got.body || {}).includes('apiSend')]).toEqual([false, false]);
      expect((await discard(sid, { token: grantToken })).status).not.toBe(200);
      expect((await run({ snippet_id: sid, mode: 'sealed' }, { token: grantToken })).status).not.toBe(200);
      expect((await row(sid)).withdrawn_at).toBeNull();
    }
    expect(await runs()).toBe(0);
  });

  // ── a snippet's run and the gate ───────────────────────────────────────────
  test('a snippet\'s run is a live sealed run for the gate — and that run can neither read, discard nor start a snippet', async () => {
    const id = await filed(SU, GRANT.su1);
    const runId = (await run({ snippet_id: id, mode: 'sealed' })).body.run_id;
    const tag = { 'X-YC-Code-Run': String(runId) };
    const me = await call('GET', '/api/users/me', { headers: tag });
    expect([me.status, me.body.user && me.body.user.user]).toEqual([200, SU]);                    // the run is live: an ordinary call goes through
    const REFUSED = { status: 403, body: { error: 'A sealed code run may not call this route.', code: 'code_run_refused', rule: 'code-runs' } };
    expect(await get(id, { headers: tag })).toEqual(REFUSED);
    expect(await discard(id, { headers: tag })).toEqual(REFUSED);
    expect(await run({ snippet_id: id, mode: 'sealed' }, { headers: tag })).toEqual(REFUSED);
    expect(await call('GET', '/API/Code-Box/Snippets/' + id + '/', { headers: tag })).toEqual(REFUSED);
    expect((await row(id)).withdrawn_at).toBeNull();
    expect(await runs()).toBe(1);
    expect((await get(id)).status).toBe(200);                                                     // untagged, the owner still reads it
    // discarding it does not end a run already open; finishing does, as for any run
    expect((await call('POST', '/api/code-box/runs/' + runId + '/finish', { body: { status: 'success', duration_ms: 5 } })).status).toBe(200);
    expect((await call('GET', '/api/users/me', { headers: tag })).status).toBe(403);
  });

  // ── discard ────────────────────────────────────────────────────────────────
  test('Discard is the owner\'s, whichever of their connections filed it, and idempotent: the first time is kept', async () => {
    const a = await filed(SU, GRANT.su1);
    const b = await filed(SU, GRANT.su2);
    const theirs = await filed(STAFF, GRANT.staff);
    const first = await discard(a);
    expect(first).toEqual({ status: 200, body: { status: 'success', id: a, withdrawn_at: expect.stringMatching(/^20\d\d-.*Z$/) } });
    await q('UPDATE mcp_snippets SET withdrawn_at = withdrawn_at - INTERVAL 1 HOUR WHERE id = ?', [a]);   // so a second write would show
    const kept = (await row(a)).withdrawn_at;
    const again = await discard(a);
    expect(again.status).toBe(200);
    expect((await row(a)).withdrawn_at).toEqual(kept);
    expect(again.body.withdrawn_at).toBe(kept.toISOString());
    expect((await discard(b)).status).toBe(200);                         // filed through the other connection
    expect([(await row(b)).withdrawn_at != null, (await row(theirs)).withdrawn_at]).toEqual([true, null]);
    // the service's own statements name the owner too: asked for another person's row, they find and change nothing
    expect(await S.withdrawOwned(pool, { id: theirs, userId: SU })).toBeNull();
    expect(await S.readOwned(pool, theirs, SU)).toBeNull();
    expect((await row(theirs)).withdrawn_at).toBeNull();
    expect((await S.readOwned(pool, theirs, STAFF)).id).toBe(theirs);
    expect(await run({ snippet_id: a, mode: 'sealed' })).toEqual({ status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: DISCARDED } });
    // the connection that filed it sees it withdrawn too (one column, one meaning)
    expect((await S.listFiledBy(pool, { userId: SU, grantId: GRANT.su1, limit: 10 })).map((r) => [r.id, r.withdrawn_at != null])).toEqual([[a, true]]);
  });

  // ── versions ───────────────────────────────────────────────────────────────
  test('version and newer_id on real rows: the newest replacement of the same owner that is not withdrawn; another person\'s row never counts', async () => {
    const v1 = await filed(SU, GRANT.su1);
    const v2 = await filed(SU, GRANT.su2, { replaces: v1, code: 'return 2;' });
    const v2b = await filed(SU, GRANT.su1, { replaces: v1, code: 'return 22;' });
    const v3 = await filed(SU, GRANT.su1, { replaces: v2, code: 'return 3;' });
    const foreign = await filed(STAFF, GRANT.staff, { code: 'return 0;' });
    await q('UPDATE mcp_snippets SET replaces_id = ? WHERE id = ?', [v1, foreign]);   // a row no writer makes: another person's naming this one
    const of = async (id) => { const s = (await get(id)).body.snippet; return [s.version, s.newer_id]; };
    expect(await of(v1)).toEqual([1, v2b]);
    expect(await of(v2)).toEqual([2, v3]);
    expect(await of(v3)).toEqual([3, null]);
    await q('UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ?', [v2b]);
    expect(await of(v1)).toEqual([1, v2]);
    await q('UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ?', [v2]);
    expect(await of(v1)).toEqual([1, null]);                             // only the other person's row is left: never offered
    expect(await S.newerOf(pool, v1, STAFF)).toBe(foreign);              // …it is that person's own business
  });

  // ── deploy order ───────────────────────────────────────────────────────────
  test('the table is not there (the migration has not run), with the setting on: the one 404 on all three, and no run row', async () => {
    const ddl = schemaFor(['mcp_snippets']);
    await q('DROP TABLE mcp_snippets');
    try {
      expect(await get(1)).toEqual(NOT_FOUND);
      expect(await discard(1)).toEqual(NOT_FOUND);
      expect(await run({ snippet_id: 1, mode: 'sealed' })).toEqual(NOT_FOUND);
      expect(await runs()).toBe(0);
    } finally {
      for (const s of ddl) await q(s);
    }
    expect((await get(await filed(SU, GRANT.su1))).status).toBe(200);
  });
});
