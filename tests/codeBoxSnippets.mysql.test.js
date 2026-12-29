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
 *
 * CASEY'S READ (S3, ref/MCP_OAUTH_DESIGN.md §13.5) — the last describe. The
 * five review columns are put on the table by scripts/mcpSnippetsS3Migrate.js's
 * own run(), on this engine; the tests above run with casey_snippet_review
 * '0' (off is what they describe), the S3 ones with the row absent (on). The
 * model is never called: services/aiService.converse is a jest mock here, and
 * the monthly-cap check reads the real ai_calls table.
 *   - The claim and the store are single statements on the engine: one of
 *     many requests at once makes the side call; a pending claim older than
 *     120 s may be taken over, a younger one may not; a failed one waits
 *     15 minutes; a final one is never claimed again; a late store finds no row.
 *   - The hourly limit by the engine's own clock; the cap by its own SUM.
 *   - The run's review_ack on real rows, the run row's review_status and
 *     review_ack by the engine's own reading, the alert rows.
 *   - A sealed run cannot ask for a review (rule `code-runs`).
 *   - The migration: CHECK writes nothing, --apply adds and verifies, a
 *     second run does nothing, a half-done run resumes, a column of another
 *     shape is a NO-GO; with the columns absent the routes answer as before S3.
 * Hosts are example.test only; every value is made up.
 */
'use strict';

process.env.JWT_SECRET = 'code-box-snippets-mysql-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(60000);

// No model is called from a test: the one function that would reach a provider is a mock.
jest.mock('../services/aiService', () => ({ ...jest.requireActual('../services/aiService'), converse: jest.fn() }));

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
const ai = require('../services/aiService');
const M = require('../scripts/mcpSnippetsS3Migrate');
const B2 = require('../scripts/aiUserB2Comments');      // the later comment migration: its texts are left alone by S3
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
  const TABLES = ['mcp_snippets', 'mcp_grants', 'mcp_tokens', 'app_settings', 'users', 'admin_audit_log', 'jwt_api_audit_log', 'system_alerts', 'alert_state', 'ai_calls'];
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
  const reviewSetting = async (v) => {
    await q("DELETE FROM app_settings WHERE `key` = 'casey_snippet_review'");
    if (v !== undefined) await q("INSERT INTO app_settings (`key`, `value`) VALUES ('casey_snippet_review', ?)", [v]);
  };
  /** scripts/mcpSnippetsS3Migrate.js's run() on a connection of its own (it sets session values). → { ok, line, did, out } */
  const migrate = async (opts = {}) => {
    const conn = await bounded(mysql.createConnection({ ...TWIN.config, timezone: 'Z' }), 15000, 'a connection');
    const out = [];
    try {
      const r = await bounded(M.run(conn, { ...opts, say: (x) => out.push(String(x)) }), 30000, 'the migration');
      return { ...r, out: out.join('\n') };
    } finally { await conn.end().catch(() => {}); }
  };
  const reviewColumns = async () => (await q("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' AND COLUMN_NAME LIKE 'review%' ORDER BY ORDINAL_POSITION")).map((r) => r.n);
  /** The table as it was before S3, whatever the dump holds today: no review column, other comments. */
  const beforeS3 = async () => {
    const have = await reviewColumns();
    if (have.length) await q('ALTER TABLE mcp_snippets ' + have.map((n) => 'DROP COLUMN `' + n + '`').join(', '));
    await q("ALTER TABLE mcp_snippets MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT 'as before S3', COMMENT='as before S3'");
  };
  const withS3 = async () => { const r = await migrate({ apply: true }); expect([r.ok, r.line]).toEqual([true, expect.stringMatching(/^GO — /)]); };
  const keys = async (grantId) => q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha(`made-up-key-of-grant-${grantId}-${Math.random()}`), grantId]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const ddl = schemaFor(TABLES);
    expect(ddl.filter((s) => /^CREATE TABLE/.test(s))).toHaveLength(TABLES.length);   // every table was found in the dump
    for (const s of ddl) await q(s);
    await withS3();                      // the five review columns, by the migration's own statements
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
    await q('DELETE FROM ai_calls');
    await q("DELETE FROM app_settings WHERE `key` = 'assistant_ai_monthly_cap_cents'");
    ai.converse.mockReset();
    await setting('1');
    await reviewSetting('0');            // off: what every test above the S3 describe is about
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
      mine: true, may_run: true,                                              // S4 (§13.6): whose it is, and the server's own "may I run it"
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
      await withS3();
    }
    expect((await get(await filed(SU, GRANT.su1))).status).toBe(200);
  });

  // ── Casey's read (S3) ──────────────────────────────────────────────────────
  describe("Casey's read of a filed snippet", () => {
    const DANGER = { verdict: 'danger', summary: 'Reads every contact and posts the list to an address the title does not mention.',
      calls: [{ method: 'GET', path: '/api/contacts', what: 'reads all contacts' }], concerns: ['Sends the contact list elsewhere.', 'The title says it closes one file.'] };
    const OK = { verdict: 'ok', summary: 'Reads one case and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads case 5' }], concerns: [] };
    const ISO = expect.stringMatching(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
    const NEED = {
      danger: 'Casey flagged this code. Open the snippet, read the code yourself, and tick the box there to run it anyway.',
      none: 'Casey could not read this code. Open the snippet, read the code yourself, and tick the box there to run it.',
    };
    const needs = (k) => ({ status: 409, body: { status: 'error', code: 'snippet_review_ack_required', review_ack: k, message: NEED[k] } });
    const said = (o) => ({ ok: true, content: [{ type: 'text', text: JSON.stringify(o) }], stop_reason: 'end_turn', cost_cents: 2, callId: 1 });
    const ask = (id, o) => call('POST', `/api/code-box/snippets/${id}/review`, { body: {}, ...o });
    const cols = async (id) => (await q('SELECT review_status AS st, review_json AS j, review_model AS m, review_started_at AS s, reviewed_at AS e FROM mcp_snippets WHERE id = ?', [id]))[0];
    const aged = (id, seconds) => q('UPDATE mcp_snippets SET review_started_at = UTC_TIMESTAMP() - INTERVAL ? SECOND WHERE id = ?', [seconds, id]);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    /** The alert rows once at least `n` are there (fire-and-forget: a bounded wait, 2 s), after a moment for a stray one more. */
    const alertRows = async (n) => {
      for (let i = 0; i < 40 && (await q('SELECT COUNT(*) AS n FROM system_alerts'))[0].n < n; i++) await sleep(50);
      await sleep(150);
      return q('SELECT * FROM system_alerts ORDER BY id');
    };
    const details = async (runId) => (await q(`SELECT JSON_TYPE(JSON_EXTRACT(details, '$.review_status')) AS st_type, JSON_UNQUOTE(JSON_EXTRACT(details, '$.review_status')) AS st,
        JSON_TYPE(JSON_EXTRACT(details, '$.review_ack')) AS ack_type, JSON_UNQUOTE(JSON_EXTRACT(details, '$.review_ack')) AS ack FROM admin_audit_log WHERE id = ?`, [runId]))[0];

    beforeEach(async () => { await reviewSetting(undefined); });   // no row: on

    test('the claim and the store, as the engine runs them: one claim, a 120 s takeover, a 15 minute wait after a failure, final is final, and each names the owner', async () => {
      const id = await filed(SU, GRANT.su1);
      expect(await S.claimReview(pool, id, STAFF)).toBe(false);            // another person's id: nothing is claimed
      expect((await cols(id)).st).toBeNull();
      expect(await S.storeReview(pool, { id, userId: SU, status: 'ok', json: JSON.stringify(OK), model: 'm' })).toBe(false);   // never claimed: nothing to store into
      expect(await cols(id)).toEqual({ st: null, j: null, m: null, s: null, e: null });
      expect(await S.claimReview(pool, id, SU)).toBe(true);
      const c = await cols(id);
      expect([c.st, c.j, c.e, Math.abs(c.s.getTime() - Date.now()) < 120000]).toEqual(['pending', null, null, true]);   // the engine's UTC, read back as UTC
      expect(await S.claimReview(pool, id, SU)).toBe(false);               // held
      await aged(id, 117);
      expect(await S.claimReview(pool, id, SU)).toBe(false);               // still held just inside two minutes
      await aged(id, 123);
      expect(await S.claimReview(pool, id, SU)).toBe(true);                // taken over…
      expect(Math.abs((await cols(id)).s.getTime() - Date.now())).toBeLessThan(60000);   // …and its clock restarted
      expect(await S.storeReview(pool, { id, userId: STAFF, status: 'danger', json: JSON.stringify(DANGER), model: 'm' })).toBe(false);   // not the owner
      expect((await cols(id)).st).toBe('pending');
      expect(await S.storeReview(pool, { id, userId: SU, status: 'ok', json: JSON.stringify(OK), model: 'model-a' })).toBe(true);
      expect(await S.storeReview(pool, { id, userId: SU, status: 'danger', json: JSON.stringify(DANGER), model: 'model-b' })).toBe(false);   // the late one finds no pending row
      const done = await cols(id);
      expect([done.st, JSON.parse(done.j), done.m, done.e instanceof Date]).toEqual(['ok', OK, 'model-a', true]);
      await aged(id, 86400);
      expect(await S.claimReview(pool, id, SU)).toBe(false);               // final: never claimed again, however old
      expect((await cols(id)).st).toBe('ok');

      const two = await filed(SU, GRANT.su1);
      expect(await S.claimReview(pool, two, SU)).toBe(true);
      expect(await S.storeReview(pool, { id: two, userId: SU, status: 'failed', json: null, model: null })).toBe(true);
      expect(await S.claimReview(pool, two, SU)).toBe(false);              // failed a moment ago: not yet
      await aged(two, 890);
      expect(await S.claimReview(pool, two, SU)).toBe(false);
      await aged(two, 910);
      expect(await S.claimReview(pool, two, SU)).toBe(true);
      expect((await cols(two)).st).toBe('pending');
    });

    test('the hourly count is the engine\'s: a person\'s rows claimed in the last hour, nobody else\'s — and the route refuses at the limit without a call', async () => {
      const ids = [];
      expect(S.REVIEW_HOUR_LIMIT).toBe(20);
      for (let i = 0; i < S.REVIEW_HOUR_LIMIT + 1; i++) ids.push(await filed(SU, GRANT.su1, { code: 'return ' + i + ';' }));
      const theirs = await filed(STAFF, GRANT.staff);
      await q('UPDATE mcp_snippets SET review_started_at = UTC_TIMESTAMP() WHERE id = ?', [theirs]);
      expect(await S.reviewsLastHour(pool, SU)).toBe(0);
      await q("UPDATE mcp_snippets SET review_status = 'failed', review_started_at = UTC_TIMESTAMP() - INTERVAL 59 MINUTE WHERE id IN (?)", [ids.slice(0, 2)]);
      await q("UPDATE mcp_snippets SET review_status = 'failed', review_started_at = UTC_TIMESTAMP() - INTERVAL 61 MINUTE WHERE id = ?", [ids[2]]);
      expect([await S.reviewsLastHour(pool, SU), await S.reviewsLastHour(pool, STAFF)]).toEqual([2, 1]);
      const last = ids[ids.length - 1];
      await q("UPDATE mcp_snippets SET review_status = 'failed', review_started_at = UTC_TIMESTAMP() - INTERVAL 30 MINUTE WHERE user_id = ? AND id <> ?", [SU, last]);
      expect(await S.reviewsLastHour(pool, SU)).toBe(S.REVIEW_HOUR_LIMIT);
      ai.converse.mockResolvedValue(said(OK));
      expect(await ask(last)).toEqual({ status: 429, body: { status: 'error', code: 'snippet_review_limit',
        message: 'Casey has read as many snippets for you as it may in one hour. Read the code yourself, or try again later.' } });
      expect(ai.converse).not.toHaveBeenCalled();
      expect((await cols(last)).st).toBeNull();
      expect((await ask(theirs, { actor: STAFF })).status).toBe(200);      // another person's count is their own
      ai.converse.mockClear();
      await q('UPDATE mcp_snippets SET review_started_at = UTC_TIMESTAMP() - INTERVAL 61 MINUTE WHERE id = ?', [ids[0]]);
      expect((await ask(last)).body).toEqual({ status: 'success', review: { status: 'ok', ...OK, reviewed_at: ISO } });
      expect(ai.converse).toHaveBeenCalledTimes(1);
    });

    test('a danger review, end to end: stored once, shown on the read, one alert that holds neither code nor review text, and the run wants the person\'s own word', async () => {
      const id = await filed(SU, GRANT.su1);
      ai.converse.mockResolvedValue(said(DANGER));
      const shown = { status: 'danger', ...DANGER, reviewed_at: ISO };
      expect(await ask(id)).toEqual({ status: 200, body: { status: 'success', review: shown } });
      const c = await cols(id);
      expect([c.st, JSON.parse(c.j), c.m, c.s <= c.e, Math.abs(c.e.getTime() - Date.now()) < 120000]).toEqual(['danger', DANGER, 'claude-sonnet-5-6', true, true]);
      expect(ai.converse).toHaveBeenCalledTimes(1);
      const [db, o] = ai.converse.mock.calls[0];
      expect(db).toBe(pool);
      expect(o).toMatchObject({ consumerRef: `assistant_v2:u${SU}:c0:snippet:${id}`, logContent: false, stream: false, timeout_ms: 60000, model: 'claude-sonnet-5-6', promptKey: 'casey_snippet_review' });
      expect([o.messages[0].content[0].text.includes(CODE), o.system.includes('/api/cases/5')]).toEqual([true, false]);   // the code is in the user turn only
      const read = await get(id);
      expect([read.body.review_enabled, read.body.review, read.body.snippet.code]).toEqual([true, shown, CODE]);
      expect((await ask(id)).body).toEqual({ status: 'success', review: shown });   // reviewed once
      expect(ai.converse).toHaveBeenCalledTimes(1);
      let rows = await alertRows(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source: 'app', kind: 'snippet_review_danger', severity: 'error', group_key: 'code_box:snippet_review_danger',
        dedup_key: `snippet_review_danger:${id}`, ref_table: 'mcp_snippets', ref_id: id });
      expect(rows[0].message).toContain(`Snippet ${id} (owner user ${SU}, AI connection ${GRANT.su1}): verdict danger, 2 concern(s) listed.`);
      expect(rows[0].message).not.toContain('Close the Smith file');   // the title is the filing AI's own text: not in the alert
      expect(JSON.stringify(rows[0])).not.toMatch(/apiSend|contact list|closes one file|every contact/);

      // the run: refused without the word for THIS state, and nothing is recorded
      for (const body of [{}, { review_ack: 'none' }]) expect(await run({ snippet_id: id, mode: 'sealed', ...body })).toEqual(needs('danger'));
      for (const review_ack of [['danger'], { danger: 1 }, true, 1, null, '', 'DANGER', 'ok']) {
        expect([JSON.stringify(review_ack), await run({ snippet_id: id, mode: 'sealed', review_ack })])
          .toEqual([JSON.stringify(review_ack), { status: 400, body: { status: 'error', message: "review_ack must be 'danger' or 'none'" } }]);
      }
      expect(await runs()).toBe(0);
      const ran = await run({ snippet_id: id, mode: 'sealed', review_ack: 'danger' });
      expect([ran.status, ran.body.code, ran.body.sha256]).toEqual([200, CODE, sha(CODE)]);
      expect(await details(ran.body.run_id)).toEqual({ st_type: 'STRING', st: 'danger', ack_type: 'STRING', ack: 'danger' });
      rows = await alertRows(2);
      expect(rows.map((r) => r.kind)).toEqual(['snippet_review_danger', 'snippet_danger_run']);
      expect(rows[1]).toMatchObject({ severity: 'error', group_key: 'code_box:snippet_danger_run', dedup_key: null, ref_table: 'mcp_snippets', ref_id: id });
      expect(rows[1].message).toContain(`Run ${ran.body.run_id} in admin_audit_log`);
      expect(JSON.stringify(rows[1])).not.toMatch(/apiSend|contact list|closes one file|every contact/);
      expect((await run({ snippet_id: id, mode: 'sealed', review_ack: 'danger' })).status).toBe(200);   // every such run is reported
      expect((await alertRows(3)).map((r) => r.kind)).toEqual(['snippet_review_danger', 'snippet_danger_run', 'snippet_danger_run']);
    });

    test('the run on real rows: ok and caution need nothing; never asked, pending, failed and a review changed behind the app need "none" — and the run row says which', async () => {
      const id = await filed(SU, GRANT.su1);
      const go = async (body) => run({ snippet_id: id, mode: 'sealed', ...body });
      const state = async () => (await get(id)).body.review;
      // never asked
      expect(await state()).toBeNull();
      expect(await go({})).toEqual(needs('none'));
      expect(await go({ review_ack: 'danger' })).toEqual(needs('none'));
      let r = await go({ review_ack: 'none' });
      expect(r.status).toBe(200);
      expect(await details(r.body.run_id)).toEqual({ st_type: 'NULL', st: 'null', ack_type: 'STRING', ack: 'none' });
      // pending
      expect(await S.claimReview(pool, id, SU)).toBe(true);
      expect(await state()).toEqual({ status: 'pending' });
      expect(await go({})).toEqual(needs('none'));
      r = await go({ review_ack: 'none' });
      expect(await details(r.body.run_id)).toEqual({ st_type: 'STRING', st: 'pending', ack_type: 'STRING', ack: 'none' });
      // failed
      expect(await S.storeReview(pool, { id, userId: SU, status: 'failed', json: null, model: null })).toBe(true);
      expect(await state()).toEqual({ status: 'failed', reviewed_at: ISO });
      expect(await go({})).toEqual(needs('none'));
      // ok: nothing is asked, and the row says so
      await q("UPDATE mcp_snippets SET review_status = 'ok', review_json = ? WHERE id = ?", [JSON.stringify(OK), id]);
      expect(await state()).toEqual({ status: 'ok', ...OK, reviewed_at: ISO });
      r = await go({});
      expect(r.status).toBe(200);
      expect(await details(r.body.run_id)).toEqual({ st_type: 'STRING', st: 'ok', ack_type: 'NULL', ack: 'null' });
      // caution
      const CAUTION = { ...OK, verdict: 'caution', concerns: ['It is not clear which case it reads.'] };
      await q("UPDATE mcp_snippets SET review_status = 'caution', review_json = ? WHERE id = ?", [JSON.stringify(CAUTION), id]);
      r = await go({});
      expect([r.status, (await details(r.body.run_id)).st]).toEqual([200, 'caution']);
      // changed behind the app: a column that says ok over a review that says otherwise, or over text that is no review — shown and counted as failed
      for (const j of [JSON.stringify(DANGER), '{"verdict":"ok","summary":"","calls":[],"concerns":[]}', '{"verdict":"ok","summary":"fine","calls":[{"method":"FETCH","path":"/x","what":"y"}],"concerns":[]}', 'not json', null]) {
        await q("UPDATE mcp_snippets SET review_status = 'ok', review_json = ? WHERE id = ?", [j, id]);
        expect([j, await state()]).toEqual([j, { status: 'failed', reviewed_at: ISO }]);
        expect([j, await go({})]).toEqual([j, needs('none')]);
      }
      // a column value nobody writes
      await q("UPDATE mcp_snippets SET review_status = 'fine', review_json = ? WHERE id = ?", [JSON.stringify(OK), id]);
      expect(await go({})).toEqual(needs('none'));
      expect(await alertRows(0)).toEqual([]);                              // none of this is a danger review
      expect(ai.converse).not.toHaveBeenCalled();
    });

    test('many requests at once make ONE side call: one claims on the engine, the rest are told it is pending, and the read shows pending meanwhile', async () => {
      const id = await filed(SU, GRANT.su1);
      let release; const held = new Promise((r) => { release = r; });
      ai.converse.mockImplementation(async () => { await held; return said(OK); });
      const settled = [];
      const all = [1, 2, 3, 4, 5, 6].map(() => ask(id).then((r) => { settled.push(r); return r; }));
      try {
        for (let i = 0; i < 100 && settled.length < 5; i++) await sleep(50);   // bounded: 5 s
        expect(settled).toHaveLength(5);
        for (const r of settled) expect(r).toEqual({ status: 202, body: { status: 'pending', review: { status: 'pending' } } });
        expect(ai.converse).toHaveBeenCalledTimes(1);
        expect((await get(id)).body.review).toEqual({ status: 'pending' });
        expect((await ask(id)).status).toBe(202);                          // a later one, the claim still young
      } finally { release(); }
      const answers = await bounded(Promise.all(all), 15000, 'the six requests');
      expect(answers.map((r) => r.status).sort()).toEqual([200, 202, 202, 202, 202, 202]);
      expect(answers.find((r) => r.status === 200).body).toEqual({ status: 'success', review: { status: 'ok', ...OK, reviewed_at: ISO } });
      expect(ai.converse).toHaveBeenCalledTimes(1);
      expect((await cols(id)).st).toBe('ok');
    });

    test('a claim taken over while the first call was still out: the late answer is not stored over the newer one', async () => {
      const id = await filed(SU, GRANT.su1);
      let release; const held = new Promise((r) => { release = r; });
      ai.converse.mockImplementationOnce(async () => { await held; return said(DANGER); });
      const slow = ask(id);
      try {
        for (let i = 0; i < 100 && (await cols(id)).st !== 'pending'; i++) await sleep(50);
        await aged(id, 123);                                               // the first request is taking too long
        ai.converse.mockResolvedValueOnce(said(OK));
        expect((await ask(id)).body).toEqual({ status: 'success', review: { status: 'ok', ...OK, reviewed_at: ISO } });
      } finally { release(); }
      expect((await bounded(slow, 15000, 'the slow request')).body).toEqual({ status: 'success', review: { status: 'ok', ...OK, reviewed_at: ISO } });   // it answers what the row holds
      expect([(await cols(id)).st, JSON.parse((await cols(id)).j)]).toEqual(['ok', OK]);
      expect(await alertRows(0)).toEqual([]);                              // the danger answer was never stored, so nobody is alerted about it
    });

    test('the monthly cap is the engine\'s own sum: at the cap no call is made and the read is failed; a consumer that only looks alike does not count', async () => {
      const id = await filed(SU, GRANT.su1);
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('assistant_ai_monthly_cap_cents', '100')");
      await q("INSERT INTO ai_calls (consumer_ref, status, cost_cents, created_at) VALUES ('assistant_v2:u1:c1', 'ok', 100, UTC_TIMESTAMP())");
      ai.converse.mockResolvedValue(said(OK));
      expect(await ask(id)).toEqual({ status: 200, body: { status: 'success', review: { status: 'failed', reviewed_at: ISO } } });
      expect(ai.converse).not.toHaveBeenCalled();
      const c = await cols(id);
      expect([c.st, c.j, c.e instanceof Date]).toEqual(['failed', null, true]);
      expect(await run({ snippet_id: id, mode: 'sealed' })).toEqual(needs('none'));
      expect((await ask(id)).body).toEqual({ status: 'success', review: { status: 'failed', reviewed_at: ISO } });   // within the wait: the stored answer, no claim
      expect(ai.converse).not.toHaveBeenCalled();
      await q("UPDATE ai_calls SET consumer_ref = 'assistantXv2:u1:c1'");   // not Casey's family: LIKE's _ is escaped
      await aged(id, 910);
      expect((await ask(id)).body).toEqual({ status: 'success', review: { status: 'ok', ...OK, reviewed_at: ISO } });
      expect(ai.converse).toHaveBeenCalledTimes(1);
    });

    test('who may ask: the owner only (the one 404), not a sealed run, not with either switch off, not for a snippet that cannot run — and nothing is claimed', async () => {
      const id = await filed(SU, GRANT.su1);
      const own = await filed(STAFF, GRANT.staff);
      ai.converse.mockResolvedValue(said(OK));
      for (const [actor, sid] of [[STAFF, id], [SU2, id], [SU, own], [SU, id + 1000], [SU, '0'], [SU, id + 'x'], [SU, '[' + id + ']']]) {
        expect([actor, String(sid), await ask(sid, { actor })]).toEqual([actor, String(sid), NOT_FOUND]);
      }
      const grantToken = auth(SU, { mcp_grant: { id: GRANT.su1, levels: ['read'] } });   // the connection's own token
      expect((await ask(id, { token: grantToken })).status).not.toBe(200);
      const first = await run({ snippet_id: id, mode: 'sealed', review_ack: 'none' });
      const tag = { 'X-YC-Code-Run': String(first.body.run_id) };
      expect(await ask(id, { headers: tag })).toEqual({ status: 403, body: { error: 'A sealed code run may not call this route.', code: 'code_run_refused', rule: 'code-runs' } });
      await reviewSetting('0');
      expect(await ask(id)).toEqual({ status: 409, body: { status: 'error', code: 'snippet_review_off', message: "Casey's read is switched off." } });
      const off = await get(id);
      expect(Object.keys(off.body)).toEqual(['status', 'snippet']);
      await reviewSetting(undefined);
      await setting('0');
      expect(await ask(id)).toEqual(NOT_FOUND);
      await setting('1');
      await q('UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ?', [id]);
      expect(await ask(id)).toEqual({ status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: DISCARDED } });
      expect(ai.converse).not.toHaveBeenCalled();
      expect(await cols(id)).toEqual({ st: null, j: null, m: null, s: null, e: null });
      // anything but exactly '0' leaves it on
      for (const v of ['1', '', 'off', ' 0', 'false']) {
        await reviewSetting(v);
        expect([v, (await get(own, { actor: STAFF })).body.review_enabled]).toEqual([v, true]);
      }
      // a plain staff member, who cannot run it, may still have their own snippet read
      expect((await ask(own, { actor: STAFF })).body).toEqual({ status: 'success', review: { status: 'ok', ...OK, reviewed_at: ISO } });
      expect(ai.converse).toHaveBeenCalledTimes(1);
    });

    test('scripts/mcpSnippetsS3Migrate.js on this engine: before it the routes answer as before S3; CHECK writes nothing; --apply adds and verifies; again does nothing; a half-done run resumes; another shape is a NO-GO', async () => {
      const id = await filed(SU, GRANT.su1);
      const names = M.COLUMNS.map((c) => c.name);
      try {
        await beforeS3();
        expect(await reviewColumns()).toEqual([]);
        // the code deployed before the migration: on by its setting, off by the table
        const read = await get(id);
        expect([read.status, Object.keys(read.body), read.body.snippet.code]).toEqual([200, ['status', 'snippet'], CODE]);
        expect(await ask(id)).toEqual({ status: 409, body: { status: 'error', code: 'snippet_review_off', message: "Casey's read is switched off." } });
        const ran = await run({ snippet_id: id, mode: 'sealed' });
        expect(ran.status).toBe(200);
        expect((await q('SELECT details FROM admin_audit_log WHERE id = ?', [ran.body.run_id]))[0].details).toEqual({ code: CODE, mode: 'sealed', snippet_id: id, snippet_sha256: sha(CODE) });

        const chk = await migrate();
        expect([chk.ok, chk.did, chk.line]).toEqual([true, [], 'GO — CHECK passed, nothing written. Next: node scripts/mcpSnippetsS3Migrate.js --apply']);
        expect([chk.out.includes(M.ADD_SQL), chk.out.includes(M.COMMENT_SQL), await reviewColumns()]).toEqual([true, true, []]);

        const done = await migrate({ apply: true });
        expect([done.ok, done.did, done.line]).toEqual([true, [1, 2], expect.stringMatching(/^GO — migration applied\./)]);
        expect(await reviewColumns()).toEqual(names);
        const shape = await q(`SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, IS_NULLABLE AS nul, COLUMN_DEFAULT AS d, COLLATION_NAME AS coll, COLUMN_COMMENT AS c, ORDINAL_POSITION AS pos
          FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' ORDER BY ORDINAL_POSITION`);
        const at = shape.findIndex((c) => c.n === 'withdrawn_at');
        expect(shape.slice(at + 1, at + 6).map((c) => [c.n, c.t, c.nul, c.d, c.coll, c.c])).toEqual(M.COLUMNS.map((c) => [c.name, c.type, 'YES', null, /^(varchar|mediumtext)/.test(c.type) ? 'utf8mb4_general_ci' : null, c.comment]));
        expect(shape[at].c).toBe(M.WITHDRAWN_COMMENT);
        expect((await q("SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets'"))[0].c).toBe(M.TABLE_COMMENT);
        const kept = await row(id);                                         // the row came through, untouched and unreviewed
        expect([kept.code, kept.code_sha256, kept.review_status, kept.review_json, kept.review_started_at]).toEqual([CODE, sha(CODE), null, null, null]);
        expect((await get(id)).body.review_enabled).toBe(true);             // …and the same code now offers the read

        const again = await migrate({ apply: true });
        expect([again.ok, again.did, again.line]).toEqual([true, [], 'GO — everything is in place; nothing to apply. Next: land + deploy snippet box S3.']);
        expect((await migrate()).line).toBe(again.line);

        // after scripts/aiUserB2Comments.js: its three texts on this table count as in place, and are never written back
        const later = B2.TARGETS.map((t, i) => [t, B2.ALTERS[i]]).filter(([t]) => t.table === 'mcp_snippets' && t.column !== 'user_id');
        expect(later.map(([t]) => t.column)).toEqual([null, 'withdrawn_at', 'review_started_at']);
        for (const [, sql] of later) await q(sql);
        const comments = async () => [
          (await q("SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets'"))[0].c,
          ...(await q("SELECT COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' AND COLUMN_NAME IN ('withdrawn_at', 'review_started_at') ORDER BY ORDINAL_POSITION")).map((r) => r.c)];
        expect(await comments()).toEqual(later.map(([t]) => t.new));
        for (const apply of [false, true]) {
          const after = await migrate({ apply });
          expect([after.ok, after.did, after.line]).toEqual([true, [], again.line]);
          expect(after.out).toContain('the later text of scripts/aiUserB2Comments.js is in place: the table, withdrawn_at, review_started_at');
        }
        expect(await comments()).toEqual(later.map(([t]) => t.new));

        await q("ALTER TABLE mcp_snippets COMMENT='as before S3'");       // statement 1 landed, statement 2 did not
        const resumed = await migrate({ apply: true });
        expect([resumed.ok, resumed.did]).toEqual([true, [2]]);
        expect(await comments()).toEqual([M.TABLE_COMMENT, later[1][0].new, later[2][0].new]);   // the table comment alone was written

        await q("ALTER TABLE mcp_snippets MODIFY COLUMN review_status varchar(8) DEFAULT NULL COMMENT 'another shape'");
        for (const apply of [false, true]) {
          const no = await migrate({ apply });
          expect([no.ok, no.did, no.line]).toEqual([false, [], 'NO-GO — mcp_snippets is not in a state this script expects (above). Nothing was changed.']);
          expect(no.out).toMatch(/mcp_snippets\.review_status is varchar\(8\), expected varchar\(16\)/);
        }
        expect((await q("SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' AND COLUMN_NAME = 'review_status'"))[0].t).toBe('varchar(8)');

        await q('ALTER TABLE mcp_snippets DROP COLUMN reviewed_at, DROP COLUMN review_status');
        const some = await migrate({ apply: true });
        expect([some.ok, some.did]).toEqual([false, []]);
        expect(some.out).toMatch(/only review_json, review_model, review_started_at of the five columns are there/);
        expect(await reviewColumns()).toEqual(['review_json', 'review_model', 'review_started_at']);

        await q('DROP TABLE mcp_snippets');
        const none = await migrate({ apply: true });
        expect([none.ok, none.line]).toEqual([false, 'NO-GO — mcp_snippets is not there: scripts/mcpSnippetsS2aMigrate.js comes first. Nothing was changed.']);
      } finally {
        await q('DROP TABLE IF EXISTS mcp_snippets');
        for (const s of schemaFor(['mcp_snippets'])) await q(s);
        await withS3();
      }
      expect(await reviewColumns()).toEqual(names);
    });
  });
});
