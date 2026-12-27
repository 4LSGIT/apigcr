// tests/codeRunConfirm.mysql.test.js
//
/**
 * Snippet box S2c on REAL MySQL — the confirmation tokens of a sealed run
 * (lib/codeRunConfirm.js, scripts/codeRunConfirmS2cMigrate.js; and the mint
 * route of routes/api.codeBox.js with lib/codeRunGate.js in front of a
 * stand-in for one route that is asked about; ref/MCP_OAUTH_DESIGN.md §13.4).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_code_confirm_test npx jest --runTestsByPath tests/codeRunConfirm.mysql.test.js --runInBand
 * A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
 * not 3306, a *_test database). This suite DROPS and recreates
 * code_run_confirms, admin_audit_log, jwt_api_audit_log and users (no foreign
 * keys, no triggers). It changes no server global and makes no account. Give
 * it a database of its own: it shares table names with
 * tests/codeBox.mysql.test.js and tests/codeBoxSnippets.mysql.test.js.
 *
 * WHAT IS LOCKED
 *   - The migration's run(): CHECK writes nothing; --apply creates the table
 *     and reads it back; again → nothing to do; a table of another shape and a
 *     database on another collation are a NO-GO.
 *   - A token is good for exactly its run, its user, its method, its path and
 *     its body hash, compared byte for byte (a method or a hash in another
 *     case is another value); a refused use spends nothing.
 *   - ONCE: of many requests arriving together with one token, exactly one
 *     passes.
 *   - TWO MINUTES, by the database's clock.
 *   - THE CAP is exact under concurrent mints, and per run.
 *   - Only the token's hash is stored.
 *   - THE WAY BACK (unspend): only a spent row, only for the request that
 *     spent it, only inside its own two minutes, which are not renewed; given
 *     back and then used by many at once, exactly one passes; the cap is not
 *     loosened by it.
 *   - End to end: the stand-in route is reached only by the confirmed request,
 *     once; a changed body is refused; a tagged request cannot mint; a run
 *     that is over mints nothing.
 *   - NOT ASKED (no `ask` on its rule in lib/codeRunRules.js, 2026-12-27): a
 *     route whose request names no destination — a follow-up task, a saved automation, a write route
 *     on no list — is reached by a live run with no confirmation; a header
 *     sent with it is taken off and spends nothing; the mint route gives no
 *     token for it; a run that is not live is still refused.
 * Every value is made up.
 */
'use strict';

process.env.JWT_SECRET = 'code-run-confirm-mysql-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/api.codeBox');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const gate = require('../lib/codeRunGate');
const rules = require('../lib/codeRunRules');
const confirms = require('../lib/codeRunConfirm');
const script = require('../scripts/codeRunConfirmS2cMigrate');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[codeRunConfirm.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

d('snippet box S2c: the confirmation tokens of a sealed run, on real MySQL', () => {
  let pool, server, base;
  const reachedBodies = [];                 // what the stand-in route was handed
  const quietHits = [];                     // what the stand-ins that are not asked about were handed: [name, body, confirmation header]
  // Every wait here is bounded: a query or a request that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const DUMP_TABLES = ['admin_audit_log', 'jwt_api_audit_log', 'users'];
  const exists = async () => (await q('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [script.TABLE]))[0].n === 1;
  async function runOn(opts) {
    const c = await pool.getConnection();
    const out = [];
    try { const r = await script.run(c, { say: (x) => out.push(String(x)), ...opts }); return { ...r, out: out.join('\n') }; } finally { c.release(); }
  }
  const BODY_SHA = sha('{"to":"someone@example.test"}');
  const args = (over = {}) => ({ runId: 41, userId: 2, method: 'POST', path: '/api/mail/send', bodySha256: BODY_SHA, label: 'send an email', ...over });
  const use = (token, over = {}) => { const a = args(over); delete a.label; return confirms.consume(pool, { token, ...a }); };
  const minted = async (over) => { const r = await confirms.mint(pool, args(over)); expect(r.ok).toBe(true); return r.token; };
  const rows = (runId = 41) => q('SELECT * FROM code_run_confirms WHERE run_id = ? ORDER BY seq', [runId]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 12, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    for (const t of [script.TABLE, ...DUMP_TABLES]) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const ddl = schemaFor(DUMP_TABLES);
    expect(ddl.filter((s) => /^CREATE TABLE/.test(s))).toHaveLength(DUMP_TABLES.length);   // every table was found in the dump
    for (const s of ddl) await q(s);
    for (const user of [2, 3]) {
      await q('INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_type, user_auth, ringcentral, roles) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, ?)',
        [user, 'staff' + user, 'S' + user, 'F', 'L', 'S' + user, 'authorized', 'staff,su']);
    }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(gate.middleware());          // as server.js mounts it: before every route
    app.use(router);
    // A stand-in for ONE route of the confirm class, behind the real staff gate. It sends nothing.
    app.post('/api/mail/send', jwtOrApiKey, (req, res) => { reachedBodies.push(req.body); res.json({ status: 'success', stand_in: true }); });
    // The order and the answers of routes/api.mail.js POST /api/mail/send/schedule: the step-up, the closed-office
    // question, then the write. "Stepped up" is a test header here (which step-up the gate honours: tests/codeRunGate.test.js).
    app.post('/api/mail/send/schedule', jwtOrApiKey, (req, res) => {
      if (req.get('X-Test-Stepped-Up') !== '1') return res.status(401).json({ error: 'Elevation required — made up.', code: 'elevation_required' });
      if (String(req.get('X-Send-While-Closed') || '') !== 'scheduled') return res.status(409).json({ status: 'error', code: 'FIRM_CLOSED', scheduled: true, message: 'Made up.' });
      reachedBodies.push(req.body);
      return res.json({ status: 'success', stand_in: true });
    });
    // Stand-ins for routes of kinds a run is NOT asked about (lib/codeRunRules.js, no `ask` on the rule): a follow-up task, a saved
    // automation, a write route on no list. Each says which confirmation header it was handed.
    const quiet = (name) => (req, res) => { quietHits.push([name, req.body, req.headers['x-yc-code-confirm']]); res.json({ status: 'success', stand_in: true }); };
    app.post('/api/followups/:id/task', jwtOrApiKey, quiet('task'));
    app.put('/workflows/:id', jwtOrApiKey, quiet('definition'));
    app.post('/api/zz-nobody-listed-this', jwtOrApiKey, quiet('unlisted'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = 'http://127.0.0.1:' + server.address().port;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) {
      await new Promise((r) => setTimeout(r, 200));   // the request log's inserts are fire-and-forget
      for (const t of [script.TABLE, ...DUMP_TABLES]) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });

  // ── the migration (runs first: the rest of the suite uses the table it makes) ──
  describe('scripts/codeRunConfirmS2cMigrate.js', () => {
    test('before it has run: the store knows a missing table when it sees one', async () => {
      expect(await exists()).toBe(false);
      const e1 = await confirms.mint(pool, args()).catch((e) => e);
      const e2 = await use('A'.repeat(43)).catch((e) => e);
      expect([confirms.tableMissing(e1), confirms.tableMissing(e2)]).toEqual([true, true]);
    });

    test('a database on another default collation → NO-GO, nothing created', async () => {
      await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
      try {
        const r = await runOn({ apply: true });
        expect([r.ok, r.created, await exists()]).toEqual([false, false, false]);
        expect(r.out).toMatch(/default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci/);
        expect(r.line).toMatch(/^NO-GO — /);
      } finally {
        await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
      }
    });

    test('what --apply made is read back: a table that came out otherwise than written is a NO-GO; and it is never altered', async () => {
      const c = await pool.getConnection();
      const out = [];
      try {
        expect(script.CREATE_SQL).toContain('label varchar(120)');
        const odd = { query: (sql, p) => c.query(sql === script.CREATE_SQL ? sql.replace('label varchar(120)', 'label varchar(121)') : sql, p) };
        const r = await script.run(odd, { apply: true, say: (x) => out.push(String(x)) });
        expect([r.ok, r.created, await exists()]).toEqual([false, true, true]);
        expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
        expect(out.join('\n')).toMatch(/code_run_confirms\.label is varchar\(121\), expected varchar\(120\)/);
        const again = await runOn({ apply: true });
        expect([again.ok, again.created]).toEqual([false, false]);
        expect(again.line).toMatch(/^NO-GO — code_run_confirms is there with another shape/);
      } finally {
        c.release();
        await q('DROP TABLE IF EXISTS code_run_confirms');
      }
    });

    test('the connection it runs on waits 5 seconds for a metadata lock, not the server\'s default', async () => {
      const c = await pool.getConnection();
      try {
        await c.query('SET SESSION lock_wait_timeout = 3600');
        const r = await script.run(c, { say: () => {} });   // CHECK: the table is absent, nothing is written
        expect([r.ok, await exists()]).toEqual([true, false]);
        expect((await c.query('SELECT @@SESSION.lock_wait_timeout AS t'))[0][0].t).toBe(5);
      } finally {
        c.destroy();   // the session setting dies with it
      }
    });

    test('CHECK writes nothing; --apply creates it, verified; again → nothing to do', async () => {
      const chk = await runOn({});
      expect([chk.ok, chk.created, await exists()]).toEqual([true, false, false]);
      expect(chk.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/codeRunConfirmS2cMigrate.js --apply');
      expect(chk.out).toContain(script.CREATE_SQL);

      const r = await runOn({ apply: true });
      expect([r.ok, r.created, await exists()]).toEqual([true, true, true]);
      expect(r.line).toMatch(/^GO — migration applied\./);
      expect(r.out).toMatch(/✓ verified: code_run_confirms reads back exactly as written/);

      const again = await runOn({ apply: true });
      expect([again.ok, again.created]).toEqual([true, false]);
      expect(again.line).toMatch(/^GO — code_run_confirms is in place as expected; nothing to apply\./);
      const chk2 = await runOn({});
      expect([chk2.ok, chk2.created]).toEqual([true, false]);
    });
  });

  // ── the store ──────────────────────────────────────────────────────────────
  describe('lib/codeRunConfirm.js', () => {
    beforeEach(async () => { await q('DELETE FROM code_run_confirms'); });

    test('a mint writes one row: the request it is for, the token\'s hash and never the token', async () => {
      const token = await minted({ path: '/api/mail/send?x=' + 'é'.repeat(20) });
      const all = await rows();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ run_id: 41, seq: 1, user_id: 2, method: 'POST', path: '/api/mail/send?x=' + 'é'.repeat(20),
        path_sha256: sha('/api/mail/send?x=' + 'é'.repeat(20)), body_sha256: BODY_SHA, label: 'send an email', token_sha256: sha(token), used_at: null });
      expect(all[0].created_at).toBeInstanceOf(Date);
      expect(JSON.stringify(all)).not.toContain(token);
      // the engine's own hash of the stored path is the stored hash
      expect((await q('SELECT SHA2(path, 256) = path_sha256 AS same FROM code_run_confirms'))[0].same).toBe(1);
    });

    test('good for exactly its run, user, method, path and body — byte for byte; a refused use spends nothing; then once', async () => {
      const token = await minted();
      const wrong = [
        { runId: 42 }, { userId: 3 }, { method: 'PUT' }, { method: 'post' }, { path: '/api/mail/send/' }, { path: '/api/mail/send?a=1' }, { path: '/API/mail/send' },
        { bodySha256: sha('{"to":"other@example.test"}') }, { bodySha256: confirms.EMPTY_SHA },
      ];
      for (const over of wrong) expect([over, await use(token, over)]).toEqual([over, false]);
      const other = 'B'.repeat(43);
      expect(await use(other)).toBe(false);
      expect(await use(token.toLowerCase() === token ? token.toUpperCase() : token.toLowerCase())).toBe(false);
      expect((await rows())[0].used_at).toBeNull();

      expect(await use(token)).toBe(true);
      expect((await rows())[0].used_at).toBeInstanceOf(Date);
      expect(await use(token)).toBe(false);
    });

    test('the stored hash is compared as bytes: the same hash in capitals is another value', async () => {
      const token = await minted();
      const r = await q(confirms.CONSUME_SQL, [sha(token).toUpperCase(), 41, 2, 'POST', sha('/api/mail/send'), BODY_SHA]);
      expect(r.affectedRows).toBe(0);
      const r2 = await q(confirms.CONSUME_SQL, [sha(token), 41, 2, 'POST', sha('/api/mail/send').toUpperCase(), BODY_SHA]);
      expect(r2.affectedRows).toBe(0);
      expect((await rows())[0].used_at).toBeNull();
    });

    test('ONCE: of 12 requests arriving together with one token, exactly one passes', async () => {
      for (let round = 0; round < 5; round++) {
        const token = await minted();
        const got = await bounded(Promise.all(Array.from({ length: 12 }, () => use(token))), 20000, 'the concurrent uses');
        expect(got.filter(Boolean)).toHaveLength(1);
      }
      expect((await q('SELECT COUNT(*) AS n FROM code_run_confirms WHERE used_at IS NOT NULL'))[0].n).toBe(5);
    });

    test('TWO MINUTES by the database clock: a second inside is good, the limit itself is not', async () => {
      const a = await minted(); const b = await minted();
      await q('UPDATE code_run_confirms SET created_at = NOW() - INTERVAL ? SECOND WHERE token_sha256 = ?', [confirms.TTL_S, sha(a)]);
      await q('UPDATE code_run_confirms SET created_at = NOW() - INTERVAL ? SECOND WHERE token_sha256 = ?', [confirms.TTL_S - 5, sha(b)]);
      expect(await use(a)).toBe(false);
      expect(await use(b)).toBe(true);
      expect(confirms.TTL_S).toBe(120);
    });

    test('THE CAP is exact under concurrent mints, numbered 1..cap with no gap, and per run', async () => {
      const N = confirms.MAX_PER_RUN + 15;
      const got = await bounded(Promise.all(Array.from({ length: N }, () => confirms.mint(pool, args()))), 30000, 'the concurrent mints');
      const ok = got.filter((r) => r.ok);
      // A mint that lost the number race three times answers 'busy', which is a refusal too: never more than the cap.
      expect(ok.length).toBeLessThanOrEqual(confirms.MAX_PER_RUN);
      while ((await rows()).length < confirms.MAX_PER_RUN) expect((await confirms.mint(pool, args())).ok).toBe(true);   // bounded: at most cap rounds
      expect((await rows()).map((r) => r.seq)).toEqual(Array.from({ length: confirms.MAX_PER_RUN }, (_, i) => i + 1));
      expect(await confirms.mint(pool, args())).toEqual({ ok: false, why: 'cap' });
      expect(await confirms.mint(pool, args())).toEqual({ ok: false, why: 'cap' });
      expect((await rows())).toHaveLength(confirms.MAX_PER_RUN);
      expect(new Set(ok.map((r) => r.token)).size).toBe(ok.length);
      // another run of the same person starts at 1
      await minted({ runId: 42 });
      expect((await rows(42)).map((r) => r.seq)).toEqual([1]);
      // a used token still counts: the cap is on confirmations, not on unspent ones
      expect(await use(ok[0].token)).toBe(true);
      expect(await confirms.mint(pool, args())).toEqual({ ok: false, why: 'cap' });
    });
  });

  // ── the way back: unspend ──────────────────────────────────────────────────
  describe('lib/codeRunConfirm.js unspend (a token given back after a question)', () => {
    beforeEach(async () => { await q('DELETE FROM code_run_confirms'); });
    const back = (token, over = {}) => { const a = args(over); delete a.label; return confirms.unspend(pool, { token, ...a }); };

    test('only a SPENT row, only for the request that spent it — run, user, method, path, body, byte for byte', async () => {
      const token = await minted();
      expect(await back(token)).toBe(false);                       // not spent: nothing to give back
      expect((await rows())[0].used_at).toBeNull();
      expect(await use(token)).toBe(true);
      const wrong = [
        { runId: 42 }, { userId: 3 }, { method: 'PUT' }, { method: 'post' }, { path: '/api/mail/send/' }, { path: '/api/mail/send?a=1' },
        { bodySha256: sha('{"to":"other@example.test"}') }, { bodySha256: confirms.EMPTY_SHA },
      ];
      for (const over of wrong) expect([over, await back(token, over)]).toEqual([over, false]);
      expect(await back('B'.repeat(43))).toBe(false);
      expect((await rows())[0].used_at).toBeInstanceOf(Date);       // still spent after every wrong try
      const other = await minted();                                 // another token of the same run and request, spent too
      expect(await use(other)).toBe(true);

      expect(await back(token)).toBe(true);
      const after = await rows();
      expect(after.map((r) => r.used_at === null)).toEqual([true, false]);   // this row, and no other
      expect(await back(token)).toBe(false);                       // once given back, there is nothing more to give
      expect(await use(token)).toBe(true);                         // and it is good for the one request again, once
      expect(await use(token)).toBe(false);
    });

    test('inside its own two minutes only, and the life is not renewed', async () => {
      const a = await minted(); const b = await minted();
      expect([await use(a), await use(b)]).toEqual([true, true]);
      const made = (await rows()).map((r) => r.created_at.getTime());
      await q('UPDATE code_run_confirms SET created_at = NOW() - INTERVAL ? SECOND WHERE token_sha256 = ?', [confirms.TTL_S, sha(a)]);
      await q('UPDATE code_run_confirms SET created_at = NOW() - INTERVAL ? SECOND WHERE token_sha256 = ?', [confirms.TTL_S - 5, sha(b)]);
      const before = (await q('SELECT created_at FROM code_run_confirms WHERE token_sha256 = ?', [sha(b)]))[0].created_at.getTime();
      expect(await back(a)).toBe(false);
      expect(await back(b)).toBe(true);
      expect((await q('SELECT created_at FROM code_run_confirms WHERE token_sha256 = ?', [sha(b)]))[0].created_at.getTime()).toBe(before);   // not touched
      expect(before).toBeLessThan(made[1]);
      await q('UPDATE code_run_confirms SET created_at = NOW() - INTERVAL ? SECOND WHERE token_sha256 = ?', [confirms.TTL_S, sha(b)]);
      expect(await use(b)).toBe(false);                             // given back, but its time is up
    });

    test('given back, then many requests arrive together with it: exactly one passes', async () => {
      for (let round = 0; round < 5; round++) {
        const token = await minted();
        expect(await use(token)).toBe(true);
        expect(await back(token)).toBe(true);
        const got = await bounded(Promise.all(Array.from({ length: 12 }, () => use(token))), 20000, 'the concurrent uses');
        expect(got.filter(Boolean)).toHaveLength(1);
      }
    });

    test('a give-back racing the uses: never more passes than gives-back plus one', async () => {
      for (let round = 0; round < 5; round++) {
        const token = await minted();
        expect(await use(token)).toBe(true);
        const got = await bounded(Promise.all([back(token), ...Array.from({ length: 10 }, () => use(token))]), 20000, 'the race');
        expect(got[0]).toBe(true);
        expect(got.slice(1).filter(Boolean).length).toBeLessThanOrEqual(1);
      }
    });

    test('the cap counts a row whatever became of it: a give-back frees no place', async () => {
      const first = await minted();
      while ((await rows()).length < confirms.MAX_PER_RUN) await minted();     // bounded: at most cap rounds
      expect(await use(first)).toBe(true);
      expect(await back(first)).toBe(true);
      expect(await confirms.mint(pool, args())).toEqual({ ok: false, why: 'cap' });
      expect(confirms.MAX_PER_RUN).toBe(40);
    });
  });

  // ── end to end: the mint route, the gate, one stand-in route ───────────────
  describe('through the gate', () => {
    const auth = (id) => jwt.sign({ sub: id, username: 'staff' + id, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    async function call(method, url, { actor = 2, body, headers = {} } = {}) {
      const res = await bounded(fetch(base + url, { method,
        headers: { Authorization: 'Bearer ' + auth(actor), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), 15000, `${method} ${url}`);
      let b = null; try { b = await res.json(); } catch (_) { /* no body */ }
      return { status: res.status, body: b };
    }
    const openRun = async (userId, details = { mode: 'sealed', code: 'x' }) => (await q(
      "INSERT INTO admin_audit_log (tool, user_id, username, route, method, status, details) VALUES ('code_box', ?, ?, '/api/code-box/runs', 'POST', 'run', ?)",
      [userId, 'staff' + userId, JSON.stringify(details)])).insertId;
    const MAIL = { to: 'someone@example.test', subject: 'Hello', body: 'Made up.' };
    const mint = (runId, over = {}, opts = {}) => call('POST', `/api/code-box/runs/${runId}/confirm`,
      { body: { method: 'POST', path: '/api/mail/send', body_sha256: sha(JSON.stringify(MAIL)), ...over }, ...opts });
    const sendMail = (runId, token, body = MAIL, opts = {}) => call('POST', '/api/mail/send',
      { body, headers: { 'X-YC-Code-Run': String(runId), ...(token ? { 'X-YC-Code-Confirm': token } : {}) }, ...opts });
    const ASK = (code) => ({ status: 428, body: { error: rules.CONFIRM_NEEDED, code, label: 'send an email' } });
    const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Live sealed run not found' } };

    beforeEach(async () => { await q('DELETE FROM code_run_confirms'); await q('DELETE FROM admin_audit_log'); reachedBodies.length = 0; quietHits.length = 0; });

    test('asked for; minted by the owner; sent once as confirmed; a changed body, a second use and another run are refused', async () => {
      const run = await openRun(2);
      expect(await sendMail(run)).toEqual(ASK('code_run_confirm_required'));
      expect(reachedBodies).toEqual([]);

      const m = await mint(run);
      expect(m).toEqual({ status: 200, body: { status: 'success', token: expect.stringMatching(confirms.TOKEN_RE), expires_in_s: 120 } });
      const token = m.body.token;
      const [row] = await q('SELECT * FROM code_run_confirms');
      expect(row).toMatchObject({ run_id: run, seq: 1, user_id: 2, method: 'POST', path: '/api/mail/send', label: 'send an email', token_sha256: sha(token), used_at: null });

      expect(await sendMail(run, token, { ...MAIL, to: 'other@example.test' })).toEqual(ASK('code_run_confirm_invalid'));
      const run2 = await openRun(2);
      expect(await sendMail(run2, token)).toEqual(ASK('code_run_confirm_invalid'));
      expect(reachedBodies).toEqual([]);
      expect((await q('SELECT used_at FROM code_run_confirms'))[0].used_at).toBeNull();

      expect(await sendMail(run, token)).toEqual({ status: 200, body: { status: 'success', stand_in: true } });
      expect(reachedBodies).toEqual([MAIL]);
      expect(await sendMail(run, token)).toEqual(ASK('code_run_confirm_invalid'));
      expect(reachedBodies).toEqual([MAIL]);
    });

    test('two sends racing with one token: the route is reached once', async () => {
      const run = await openRun(2);
      const token = (await mint(run)).body.token;
      const got = await Promise.all(Array.from({ length: 6 }, () => sendMail(run, token)));
      expect(got.map((r) => r.status).sort()).toEqual([200, 428, 428, 428, 428, 428]);
      expect(reachedBodies).toEqual([MAIL]);
    });

    test('who may mint: not a tagged request, not another person, not for a run that is over, a page-mode run or a view-as run', async () => {
      const run = await openRun(2);
      expect(await mint(run, {}, { headers: { 'X-YC-Code-Run': String(run) } })).toEqual({ status: 403, body: { error: rules.FIXED, code: 'code_run_refused', rule: 'code-runs' } });
      expect(await mint(run, {}, { actor: 3 })).toEqual(NOT_FOUND);
      expect(await mint(await openRun(2, { mode: 'page', code: 'x' }))).toEqual(NOT_FOUND);
      expect(await mint(await openRun(2, { code: 'x' }))).toEqual(NOT_FOUND);
      expect(await mint(await openRun(2, { mode: 'sealed', code: 'x', target_user_id: 3 }))).toEqual(NOT_FOUND);
      const over = await openRun(2);
      await q("UPDATE admin_audit_log SET status = 'success' WHERE id = ?", [over]);
      expect(await mint(over)).toEqual(NOT_FOUND);
      const old = await openRun(2);
      await q('UPDATE admin_audit_log SET created_at = NOW() - INTERVAL ? MINUTE WHERE id = ?', [gate.RUN_LIFETIME_MIN, old]);
      expect(await mint(old)).toEqual(NOT_FOUND);
      expect(await q('SELECT id FROM code_run_confirms')).toEqual([]);
      // and a token minted while the run was live is no good once it is over
      const token = (await mint(run)).body.token;
      await q("UPDATE admin_audit_log SET status = 'success' WHERE id = ?", [run]);
      expect((await sendMail(run, token)).body).toMatchObject({ code: 'code_run_refused', rule: 'run' });
      expect(reachedBodies).toEqual([]);
    });

    test('a route that answers with a question gives the token back on the real engine: asked twice, reached once, with one token', async () => {
      const run = await openRun(2);
      const ASKED = { to: 'someone@example.test', subject: 'Hello', body: 'Made up.', send_at: '2031-01-04T15:00:00Z' };
      const sched = (token, headers = {}) => call('POST', '/api/mail/send/schedule', { body: ASKED, headers: { 'X-YC-Code-Run': String(run), 'X-YC-Code-Confirm': token, ...headers } });
      const token = (await mint(run, { path: '/api/mail/send/schedule', body_sha256: sha(JSON.stringify(ASKED)) })).body.token;
      const spent = async () => (await q('SELECT used_at FROM code_run_confirms'))[0].used_at !== null;

      expect(await sched(token)).toMatchObject({ status: 401, body: { code: 'elevation_required' } });
      expect([await spent(), reachedBodies]).toEqual([false, []]);
      expect(await sched(token, { 'X-Test-Stepped-Up': '1' })).toMatchObject({ status: 409, body: { code: 'FIRM_CLOSED', scheduled: true } });
      expect([await spent(), reachedBodies]).toEqual([false, []]);
      expect(await sched(token, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' })).toEqual({ status: 200, body: { status: 'success', stand_in: true } });
      expect([await spent(), reachedBodies]).toEqual([true, [ASKED]]);
      expect(await sched(token, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' })).toMatchObject({ status: 428, body: { code: 'code_run_confirm_invalid' } });
      expect(reachedBodies).toEqual([ASKED]);
      expect(await q('SELECT COUNT(*) AS n FROM code_run_confirms')).toEqual([{ n: 1 }]);
    });

    test('a shell POST with no content (JSON type, length 0) is confirmed with the hash of nothing and reaches the route', async () => {
      const run = await openRun(2);
      const empty = (token) => bounded(fetch(base + '/api/mail/send', { method: 'POST',
        headers: { Authorization: 'Bearer ' + auth(2), 'Content-Type': 'application/json', 'X-YC-Code-Run': String(run), ...(token ? { 'X-YC-Code-Confirm': token } : {}) } }), 15000, 'the empty POST');
      expect((await empty()).status).toBe(428);
      const token = (await mint(run, { body_sha256: confirms.EMPTY_SHA })).body.token;
      expect((await empty(token)).status).toBe(200);
      expect(reachedBodies).toEqual([{}]);
    });

    test('a route of a kind that is not asked about: reached with no confirmation, a header sent with it is taken off and its token stays unused, and no token is minted for it', async () => {
      const run = await openRun(2);
      const token = (await mint(run)).body.token;                     // a real, unused token of this run (for the send)
      const NOT = { status: 400, body: { status: 'error', code: 'not_confirm_class', message: 'This request is not one a sealed run needs a confirmation for' } };
      for (const [kind, method, url] of [['task', 'POST', '/api/followups/7/task'], ['definition', 'PUT', '/workflows/7'], ['unlisted', 'POST', '/api/zz-nobody-listed-this']]) {
        quietHits.length = 0;
        const body = { made: 'up', kind };
        expect([kind, await call(method, url, { body, headers: { 'X-YC-Code-Run': String(run) } })]).toEqual([kind, { status: 200, body: { status: 'success', stand_in: true } }]);
        expect([kind, await call(method, url, { body, headers: { 'X-YC-Code-Run': String(run), 'X-YC-Code-Confirm': token } })]).toEqual([kind, { status: 200, body: { status: 'success', stand_in: true } }]);
        expect(quietHits).toEqual([[kind, body, undefined], [kind, body, undefined]]);
        expect([kind, await mint(run, { method, path: url, body_sha256: sha(JSON.stringify(body)) })]).toEqual([kind, NOT]);
        // still a run's call: a run that is not live is refused, asked about or not
        expect((await call(method, url, { body, headers: { 'X-YC-Code-Run': String(run + 1000) } })).body).toMatchObject({ code: 'code_run_refused', rule: 'run' });
      }
      expect(await q('SELECT seq, used_at FROM code_run_confirms')).toEqual([{ seq: 1, used_at: null }]);
      // and the token is still good for the request it was minted for
      expect(await sendMail(run, token)).toEqual({ status: 200, body: { status: 'success', stand_in: true } });
    });

    test('the cap through the route: the 41st confirmation of a run is a 429', async () => {
      const run = await openRun(2);
      for (let i = 0; i < confirms.MAX_PER_RUN; i++) expect((await mint(run)).status).toBe(200);
      expect(await mint(run)).toEqual({ status: 429, body: { status: 'error', code: 'code_run_confirm_cap', message: 'This run has used its 40 confirmations' } });
    });
  });
});
