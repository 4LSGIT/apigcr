// tests/codeBoxSnippetOpeners.mysql.test.js
//
/**
 * Snippet box S4 on REAL MySQL — the people an owner names
 * (services/mcpSnippets.js openersOf / setOpeners / isOpener / readFor, the
 * routes of routes/api.codeBox.js, scripts/mcpSnippetOpenersS4Migrate.js;
 * ref/MCP_OAUTH_DESIGN.md §13.6), on production DDL from ref/database.sql.
 * The table mcp_snippet_openers is made HERE by the migration script's own
 * run(), on this engine — it reaches ref/database.sql only once the script
 * has run on the live database.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_snip_s4_test npx jest --runTestsByPath tests/codeBoxSnippetOpeners.mysql.test.js --runInBand
 * A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
 * not 3306, a *_test database). This suite DROPS and recreates
 * mcp_snippet_openers, mcp_snippets, mcp_grants, mcp_tokens, app_settings,
 * users, admin_audit_log, jwt_api_audit_log, system_alerts and alert_state
 * (no foreign keys, no triggers). It changes no server global and makes no
 * account. Give it a database of its own: it shares table names with
 * tests/codeBoxSnippets.mysql.test.js and tests/mcpSnippetTools.mysql.test.js.
 *
 * WHAT IS LOCKED
 *   - THE MIGRATION on this engine: CHECK writes nothing and prints the
 *     plan; --apply creates and verifies; a second run does nothing; a table
 *     of another shape is a NO-GO, never altered.
 *   - ACTIVE STAFF by the engine's own LIKE and <>, on real rows: authorized,
 *     a longer value that begins with it, disabled, a value that only
 *     contains the word, user_type 0. A named person who stops being active
 *     staff stays in the table and opens nothing; active again, they do.
 *   - THE REPLACE is one transaction: a list with one bad name leaves the old
 *     rows exactly as they were (their added_at too); another owner's rows
 *     are never touched; added_at is the engine's UTC.
 *   - readFor: the owner gets what readOwned returns; a named person the same
 *     columns; anyone else, and an id that is not a number, nothing.
 *   - THE TABLE MISSING: nobody is named — the readers answer empty / no, the
 *     owner still reads their own, a named person gets the one 404, and
 *     saving a list is a 503.
 *   - END TO END through the real router behind the real staff gate and the
 *     real code-run gate: the owner saves a list (superuser by the stored
 *     row, the password step-up), the named person reads the snippet and
 *     runs it as themselves on Casey's ok, the run's row is theirs and names
 *     the owner by the engine's own reading, that run is a live sealed run
 *     for the gate — and cannot read or set the list; then each condition
 *     taken away refuses the next run.
 * Hosts are example.test only; every name is made up.
 */
'use strict';

process.env.JWT_SECRET = 'code-box-snippet-openers-mysql-test-secret';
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
const M = require('../scripts/mcpSnippetOpenersS4Migrate');
const M3 = require('../scripts/mcpSnippetsS3Migrate');
const B2 = require('../scripts/aiUserB2Comments');      // the later comment migration: its texts count as this table's shape
const { mintElevationToken } = require('../lib/auth.superuser');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[codeBoxSnippetOpeners.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

d('snippet box S4: the people an owner names, on real MySQL', () => {
  let pool, server, base;
  // Every wait here is bounded: a query or a request that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const DUMPED = ['mcp_snippets', 'mcp_grants', 'mcp_tokens', 'app_settings', 'users', 'admin_audit_log', 'jwt_api_audit_log', 'system_alerts', 'alert_state'];
  const OPENERS = 'mcp_snippet_openers';
  // 6: the owner, a superuser. 7: plain staff. 8: a superuser whose user_auth is a longer value. 9: disabled.
  // 10: user_type 0. 12: a value that only CONTAINS the word. 13: plain staff, who owns a snippet too.
  const OWNER = 6; const NAMED = 7; const LONGER = 8; const DISABLED = 9; const NOT_STAFF = 10; const LOOKALIKE = 12; const OTHER_OWNER = 13;
  const PEOPLE = [
    [OWNER, 'Olive Owner', 1, 'authorized', 'it,staff,su'], [NAMED, 'Nat Named', 1, 'authorized', 'staff'], [LONGER, 'Lou Longer', 1, 'authorized - 2fa', 'su'],
    [DISABLED, 'Dee Disabled', 1, 'disabled', 'staff'], [NOT_STAFF, 'Zed Zero', 0, 'authorized', 'staff'], [LOOKALIKE, 'Una Unauthorized', 1, 'unauthorized', 'staff'],
    [OTHER_OWNER, 'Pat Plain', 1, 'authorized', 'staff'],
  ];
  const GRANT = {};
  const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn [c.status, \'é😀\'];  \n';
  const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
  const SEALED_REFUSED = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };
  const OK = { verdict: 'ok', summary: 'Reads one case and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads case 5' }], concerns: [] };

  const auth = (id, extra = {}) => jwt.sign({ sub: id, username: 'staff' + id, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
  async function call(method, url, { actor = OWNER, body, headers = {} } = {}) {
    const res = await bounded(fetch(base + url, { method,
      headers: { Authorization: 'Bearer ' + auth(actor), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), 15000, `${method} ${url}`);
    let b = null; try { b = await res.json(); } catch (_) { /* no body */ }
    return { status: res.status, body: b };
  }
  const get = (id, o) => call('GET', '/api/code-box/snippets/' + id, o);
  const run = (body, o) => call('POST', '/api/code-box/runs', { body, ...o });
  const save = (users, o = {}) => call('PUT', '/api/code-box/snippet-openers', { body: { users }, headers: { 'X-SU-Elevation': mintElevationToken(o.actor || OWNER) }, ...o });
  const filed = async (userId, grantId) => (await S.file(pool, { userId, grantId, clientName: 'Example AI', title: 'Close the Smith file', purpose: 'p', code: CODE, replaces: null })).id;
  const reviewed = (id) => q("UPDATE mcp_snippets SET review_status = 'ok', review_json = ?, review_started_at = UTC_TIMESTAMP(), reviewed_at = UTC_TIMESTAMP() WHERE id = ?", [JSON.stringify(OK), id]);
  const table = () => q(`SELECT owner_user_id AS o, opener_user_id AS u, added_at AS at FROM ${OPENERS} ORDER BY owner_user_id, opener_user_id`);
  const pairs = async () => (await table()).map((r) => [r.o, r.u]);
  const exists = async () => (await q('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [OPENERS]))[0].n === 1;
  /** A migration script's run() on a connection of its own (it sets session values). → { ok, line, created, out } */
  const migrate = async (script, opts = {}) => {
    const conn = await bounded(mysql.createConnection({ ...TWIN.config, timezone: 'Z' }), 15000, 'a connection');
    const out = [];
    try {
      const r = await bounded(script.run(conn, { ...opts, say: (x) => out.push(String(x)) }), 30000, 'the migration');
      return { ...r, out: out.join('\n') };
    } finally { await conn.end().catch(() => {}); }
  };
  const made = async () => { const r = await migrate(M, { apply: true }); expect([r.ok, r.line]).toEqual([true, expect.stringMatching(/^GO — /)]); };
  const rejection = async (p) => { try { await p; return null; } catch (e) { return e; } };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    for (const t of [OPENERS, ...DUMPED]) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const ddl = schemaFor(DUMPED);
    expect(ddl.filter((s) => /^CREATE TABLE/.test(s))).toHaveLength(DUMPED.length);   // every table was found in the dump
    for (const s of ddl) await q(s);
    expect((await migrate(M3, { apply: true })).ok).toBe(true);                       // Casey's review columns, whatever the dump holds
    await made();
    for (const [user, name, type, user_auth, roles] of PEOPLE) {
      await q('INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_type, user_auth, ringcentral, roles) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
        [user, 'staff' + user, name, 'F', 'L', 'S' + user, type, user_auth, roles]);
    }
    for (const [name, userId] of [['owner', OWNER], ['other', OTHER_OWNER]]) {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version)
        VALUES (?, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1)`, [userId]);
      GRANT[name] = r.insertId;
      await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha('made-up-key-of-grant-' + r.insertId), r.insertId]);
    }
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_snippets_enabled', '1')");   // casey_snippet_review: no row = on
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
      for (const t of [OPENERS, ...DUMPED]) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  beforeEach(async () => {
    for (const [user, , type, user_auth, roles] of PEOPLE) await q('UPDATE users SET user_type = ?, user_auth = ?, roles = ? WHERE user = ?', [type, user_auth, roles, user]);
    if (!(await exists())) await made();
    await q(`DELETE FROM ${OPENERS}`);
    await q('DELETE FROM mcp_snippets');
    await q('DELETE FROM admin_audit_log');
  });

  test('scripts/mcpSnippetOpenersS4Migrate.js on this engine: CHECK writes nothing and prints the plan; --apply creates and verifies; again does nothing; another shape is a NO-GO, never altered', async () => {
    await q(`DROP TABLE ${OPENERS}`);
    try {
      const chk = await migrate(M);
      expect([chk.ok, chk.created, chk.line]).toEqual([true, false, 'GO — CHECK passed, nothing written. Next: node scripts/mcpSnippetOpenersS4Migrate.js --apply']);
      expect([chk.out.includes(M.CREATE_SQL), await exists()]).toEqual([true, false]);

      const done = await migrate(M, { apply: true });
      expect([done.ok, done.created, done.line]).toEqual([true, true, 'GO — migration applied. Next: land + deploy snippet box S4 (any commit regenerates ref/database.sql).']);
      const cols = await q(`SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, IS_NULLABLE AS nul, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS c FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [OPENERS]);
      expect(cols.map((c) => [c.n, c.t, c.nul, c.dflt, c.c])).toEqual(M.COLUMNS.map((c) => [c.name, c.type, 'NO', c.dflt || null, c.comment]));
      const [t] = await q('SELECT TABLE_COLLATION AS coll, ENGINE AS e, TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [OPENERS]);
      expect([t.coll, t.e, t.c]).toEqual(['utf8mb4_general_ci', 'InnoDB', M.SHAPE.comment]);
      const keys = await q('SELECT INDEX_NAME AS k, COLUMN_NAME AS c, NON_UNIQUE AS nu FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX', [OPENERS]);
      expect(keys.map((k) => [k.k, k.c, Number(k.nu)])).toEqual([['PRIMARY', 'owner_user_id', 0], ['PRIMARY', 'opener_user_id', 0]]);

      await q(`INSERT INTO ${OPENERS} (owner_user_id, opener_user_id) VALUES (?, ?)`, [OWNER, NAMED]);
      const again = await migrate(M, { apply: true });
      expect([again.ok, again.created, again.line]).toEqual([true, false, 'GO — mcp_snippet_openers is in place as expected; nothing to apply. Next: land + deploy snippet box S4.']);
      expect((await migrate(M)).line).toBe(again.line);
      expect(await pairs()).toEqual([[OWNER, NAMED]]);                   // a re-run keeps the rows

      // after scripts/aiUserB2Comments.js: its two texts on this table are an accepted shape, half way through and done
      const later = B2.TARGETS.map((t, i) => [t, B2.ALTERS[i]]).filter(([t]) => t.table === OPENERS);
      expect(later.map(([t]) => t.column)).toEqual([null, 'owner_user_id']);
      for (const [n, [, sql]] of later.entries()) {
        await q(sql);
        for (const apply of [false, true]) {
          const after = await migrate(M, { apply });
          expect([after.ok, after.created, after.line]).toEqual([true, false, again.line]);
          expect(after.out).toContain(`the later text of scripts/aiUserB2Comments.js is in place: ${['the table', 'the table, owner_user_id'][n]}`);
        }
      }
      expect((await q('SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [OPENERS]))[0].c).toBe(later[0][0].new);
      expect(await pairs()).toEqual([[OWNER, NAMED]]);

      await q(`ALTER TABLE ${OPENERS} ADD KEY extra_key (opener_user_id), MODIFY COLUMN added_at datetime DEFAULT NULL COMMENT 'another shape'`);
      for (const apply of [false, true]) {
        const no = await migrate(M, { apply });
        expect([no.ok, no.created, no.line]).toEqual([false, false, 'NO-GO — mcp_snippet_openers is there with another shape (above); this script never alters a table. Nothing was changed.']);
        expect(no.out).toMatch(/unexpected index extra_key/);
        expect(no.out).toMatch(/mcp_snippet_openers\.added_at IS_NULLABLE YES, expected NO/);
      }
      expect(await pairs()).toEqual([[OWNER, NAMED]]);
    } finally {
      await q(`DROP TABLE IF EXISTS ${OPENERS}`);
      await made();
    }
  });

  test('ACTIVE STAFF by the engine\'s own predicate: who can be named, who counts once named, and that a row which stops counting stays in the table', async () => {
    // who can be named: authorized, and a longer value that begins with it
    expect(await S.setOpeners(pool, OWNER, [LONGER, NAMED])).toEqual({ before: [], after: [NAMED, LONGER] });
    expect(await S.openersOf(pool, OWNER)).toEqual([{ user: LONGER, user_name: 'Lou Longer' }, { user: NAMED, user_name: 'Nat Named' }]);   // by name
    const rows = await table();
    expect(rows.map((r) => [r.o, r.u])).toEqual([[OWNER, NAMED], [OWNER, LONGER]]);
    for (const r of rows) expect(Math.abs(r.at.getTime() - Date.now())).toBeLessThan(120000);   // the engine's UTC, read back as UTC
    // who cannot: each leaves the list exactly as it was
    for (const bad of [DISABLED, NOT_STAFF, LOOKALIKE, 9999]) {
      const e = await rejection(S.setOpeners(pool, OWNER, [NAMED, bad]));
      expect([bad, e && e.status, e && e.message]).toEqual([bad, 400, 'Everyone named must be an active staff member']);
      expect(await table()).toEqual(rows);
    }
    expect(await S.staffToName(pool, OWNER)).toEqual([{ user: LONGER, user_name: 'Lou Longer' }, { user: NAMED, user_name: 'Nat Named' }, { user: OTHER_OWNER, user_name: 'Pat Plain' }]);
    // named, then no longer active staff: the row stays, and counts for nothing — each way of stopping, and back
    for (const [col, off, on] of [['user_auth', 'disabled', 'authorized'], ['user_type', 0, 1], ['user_auth', 'unauthorized', 'authorized - anything']]) {
      expect([col, off, await S.isOpener(pool, OWNER, NAMED)]).toEqual([col, off, true]);
      await q(`UPDATE users SET ${col} = ? WHERE user = ?`, [off, NAMED]);
      expect([await S.isOpener(pool, OWNER, NAMED), await S.openersOf(pool, OWNER), await pairs()]).toEqual([false, [{ user: LONGER, user_name: 'Lou Longer' }], [[OWNER, NAMED], [OWNER, LONGER]]]);
      await q(`UPDATE users SET ${col} = ? WHERE user = ?`, [on, NAMED]);
    }
    expect(await S.isOpener(pool, OWNER, NAMED)).toBe(true);
    // the pair is ordered: naming someone does not make the owner THEIR opener; and nobody is their own
    expect([await S.isOpener(pool, NAMED, OWNER), await S.isOpener(pool, OWNER, OWNER), await S.isOpener(pool, OWNER, OTHER_OWNER)]).toEqual([false, false, false]);
  });

  test('THE REPLACE is one transaction on the engine: the whole list changes or none of it; another owner\'s rows are never touched', async () => {
    await S.setOpeners(pool, OTHER_OWNER, [NAMED, OWNER]);
    await S.setOpeners(pool, OWNER, [NAMED, LONGER]);
    await q(`UPDATE ${OPENERS} SET added_at = added_at - INTERVAL 1 DAY`);           // so a rewrite would show
    const before = await table();
    // one bad name among good ones: the DELETE that already ran inside the span is undone with it
    const e = await rejection(S.setOpeners(pool, OWNER, [OTHER_OWNER, DISABLED]));
    expect([e && e.status, await table()]).toEqual([400, before]);
    // refused before the database is asked: the engine is never handed a list in a list (it would read [[7]] as 7)
    for (const bad of [[[NAMED]], [String(NAMED)], [OWNER], [NAMED, NAMED], 'x']) expect([(await rejection(S.setOpeners(pool, OWNER, bad))).status, await table()]).toEqual([400, before]);
    // a good list: the owner's rows are replaced, each written now; the other owner's are as they were
    expect(await S.setOpeners(pool, OWNER, [OTHER_OWNER])).toEqual({ before: [NAMED, LONGER], after: [OTHER_OWNER] });
    const after = await table();
    expect(after.map((r) => [r.o, r.u])).toEqual([[OWNER, OTHER_OWNER], [OTHER_OWNER, OWNER], [OTHER_OWNER, NAMED]]);
    expect(after.filter((r) => r.o === OTHER_OWNER)).toEqual(before.filter((r) => r.o === OTHER_OWNER));
    expect(Math.abs(after[0].at.getTime() - Date.now())).toBeLessThan(120000);
    expect(await S.setOpeners(pool, OWNER, [])).toEqual({ before: [OTHER_OWNER], after: [] });
    expect((await pairs()).filter((p) => p[0] === OWNER)).toEqual([]);
  });

  test('readFor on real rows: the owner gets what readOwned returns, a named person the same row, anyone else nothing — and an id that is not a number never reaches the engine', async () => {
    const id = await filed(OWNER, GRANT.owner);
    await S.setOpeners(pool, OWNER, [NAMED]);
    const own = await S.readOwned(pool, id, OWNER);
    expect(await S.readFor(pool, id, OWNER)).toEqual(own);
    expect(await S.readFor(pool, id, NAMED)).toEqual(own);
    expect([own.user_id, own.code, Number(own.bytes)]).toEqual([OWNER, CODE, Buffer.byteLength(CODE, 'utf8')]);
    for (const who of [LONGER, OTHER_OWNER, DISABLED, 9999]) expect([who, await S.readFor(pool, id, who)]).toEqual([who, null]);
    expect(await S.readFor(pool, id + 1000, NAMED)).toBeNull();
    // what the engine does with a list where an id belongs: it reads it as the number — so the service never hands it one
    expect((await q('SELECT COUNT(*) AS n FROM mcp_snippets WHERE id = ?', [[id]]))[0].n).toBe(1);
    for (const [sid, who] of [[[id], NAMED], [String(id), NAMED], [id, [NAMED]], [id, String(NAMED)]]) expect(await S.readFor(pool, sid, who)).toBeNull();
    expect(await S.readOwned(pool, id, NAMED)).toBeNull();               // readOwned is the owner's, as it was
  });

  test('THE TABLE MISSING (the migration has not run): nobody is named — the owner reads their own, a named person gets the one 404, and saving a list is a 503', async () => {
    const id = await filed(OWNER, GRANT.owner);
    await S.setOpeners(pool, OWNER, [NAMED]);
    expect((await get(id, { actor: NAMED })).status).toBe(200);
    await q(`DROP TABLE ${OPENERS}`);
    try {
      expect([await S.openersOf(pool, OWNER), await S.isOpener(pool, OWNER, NAMED), await S.readFor(pool, id, NAMED)]).toEqual([[], false, null]);
      expect((await S.readFor(pool, id, OWNER)).id).toBe(id);
      const e = await rejection(S.setOpeners(pool, OWNER, [NAMED]));
      expect([e && e.code, S.openersTableMissing(e), S.tableMissing(e)]).toEqual(['ER_NO_SUCH_TABLE', true, false]);
      expect(await get(id, { actor: NAMED })).toEqual(NOT_FOUND);
      expect((await get(id)).status).toBe(200);
      await reviewed(id);
      expect(await run({ snippet_id: id, mode: 'sealed' }, { actor: NAMED })).toEqual(SEALED_REFUSED);
      expect((await call('GET', '/api/code-box/snippet-openers')).body).toMatchObject({ status: 'success', can_name: true, openers: [] });
      expect(await save([NAMED])).toEqual({ status: 503, body: { status: 'error', code: 'snippet_openers_not_set_up', message: 'Naming people is not set up on this server yet.' } });
    } finally {
      await q(`DROP TABLE IF EXISTS ${OPENERS}`);
      await made();
    }
  });

  test('END TO END: the owner names a person; that person reads the snippet and runs it AS THEMSELVES on Casey\'s ok; the run is theirs, names the owner, and cannot touch the list — then each condition taken away refuses the next run', async () => {
    const id = await filed(OWNER, GRANT.owner);
    const theirs = await filed(OTHER_OWNER, GRANT.other);
    // before anyone is named: the stranger's answers
    expect(await get(id, { actor: NAMED })).toEqual(NOT_FOUND);
    expect(await run({ snippet_id: id, mode: 'sealed' }, { actor: NAMED })).toEqual(SEALED_REFUSED);
    expect(await run({ snippet_id: id + 1000, mode: 'sealed' }, { actor: NAMED })).toEqual(SEALED_REFUSED);

    // the owner names them: a superuser by the stored row, with the step-up
    expect((await call('PUT', '/api/code-box/snippet-openers', { body: { users: [NAMED] } })).body).toEqual({ error: 'Confirm your password to continue.', code: 'elevation_required' });
    expect((await save([NAMED], { actor: NAMED })).status).toBe(403);
    expect(await pairs()).toEqual([]);
    expect(await save([NAMED])).toEqual({ status: 200, body: { status: 'success', openers: [{ user: NAMED, user_name: 'Nat Named' }] } });
    expect(await pairs()).toEqual([[OWNER, NAMED]]);
    const [set] = await q("SELECT user_id, status, details FROM admin_audit_log WHERE tool = 'code_box' AND status = 'openers_set'");
    expect([set.user_id, set.details]).toEqual([OWNER, { before: [], after: [NAMED] }]);
    const listed = await call('GET', '/api/code-box/snippet-openers');
    expect(listed.body).toEqual({ status: 'success', can_name: true, max: 20, openers: [{ user: NAMED, user_name: 'Nat Named' }],
      staff: [{ user: LONGER, user_name: 'Lou Longer' }, { user: NAMED, user_name: 'Nat Named' }, { user: OTHER_OWNER, user_name: 'Pat Plain' }] });

    // the named person reads it
    const read = await get(id, { actor: NAMED });
    expect([read.status, read.body.snippet.mine, read.body.snippet.owner_name, read.body.snippet.may_run, read.body.snippet.code]).toEqual([200, false, 'Olive Owner', true, CODE]);
    expect((await get(theirs, { actor: NAMED })).status).toBe(404);       // another owner's: not named there
    // …cannot discard it; before Casey has read it a run needs their own word, as the owner's would
    expect(await call('POST', `/api/code-box/snippets/${id}/withdraw`, { actor: NAMED, body: {} })).toEqual(NOT_FOUND);
    const needs = (word) => ({ status: 409, body: { status: 'error', code: 'snippet_review_ack_required', review_ack: word, message: router.REVIEW_ACK_NEEDED[word] } });
    expect(await run({ snippet_id: id, mode: 'sealed' }, { actor: NAMED })).toEqual(needs('none'));
    expect(await run({ snippet_id: id, mode: 'sealed', review_ack: 'danger' }, { actor: NAMED })).toEqual(needs('none'));
    expect((await q("SELECT COUNT(*) AS n FROM admin_audit_log WHERE status = 'run'"))[0].n).toBe(0);
    const unread = await run({ snippet_id: id, mode: 'sealed', review_ack: 'none' }, { actor: NAMED });
    expect(unread.status).toBe(200);
    const [u] = await q(`SELECT user_id, JSON_EXTRACT(details, '$.snippet_owner_user_id') AS owner, JSON_TYPE(JSON_EXTRACT(details, '$.review_status')) AS st,
        JSON_UNQUOTE(JSON_EXTRACT(details, '$.review_ack')) AS ack FROM admin_audit_log WHERE id = ?`, [unread.body.run_id]);
    expect([u.user_id, Number(u.owner), u.st, u.ack]).toEqual([NAMED, OWNER, 'NULL', 'none']);
    expect((await q('SELECT withdrawn_at FROM mcp_snippets WHERE id = ?', [id]))[0].withdrawn_at).toBeNull();

    // Casey's ok: the run opens, as the named person
    await reviewed(id);
    const ran = await run({ snippet_id: id, mode: 'sealed' }, { actor: NAMED });
    expect(ran).toEqual({ status: 200, body: { status: 'success', run_id: expect.any(Number), mode: 'sealed', lifetime_s: gate.RUN_LIFETIME_MIN * 60, snippet_id: id, sha256: sha(CODE), code: CODE } });
    const [a] = await q(`SELECT user_id, username, status, JSON_EXTRACT(details, '$.snippet_owner_user_id') AS owner, JSON_UNQUOTE(JSON_EXTRACT(details, '$.review_status')) AS st,
        JSON_TYPE(JSON_EXTRACT(details, '$.review_ack')) AS ack, SHA2(JSON_UNQUOTE(JSON_EXTRACT(details, '$.code')), 256) AS code_hash FROM admin_audit_log WHERE id = ?`, [ran.body.run_id]);
    expect([a.user_id, a.username, a.status, Number(a.owner), a.st, a.ack, a.code_hash]).toEqual([NAMED, 'staff' + NAMED, 'run', OWNER, 'ok', 'NULL', sha(CODE)]);
    // it is a live sealed run for the gate — the named person's own, not the owner's — and it can neither read nor set the list
    const tag = { 'X-YC-Code-Run': String(ran.body.run_id) };
    const me = await call('GET', '/api/users/me', { actor: NAMED, headers: tag });
    expect([me.status, me.body.user && me.body.user.user]).toEqual([200, NAMED]);
    expect((await call('GET', '/api/users/me', { actor: OWNER, headers: tag })).status).toBe(403);
    const REFUSED = { status: 403, body: { error: 'A sealed code run may not call this route.', code: 'code_run_refused', rule: 'code-runs' } };
    expect(await call('GET', '/api/code-box/snippet-openers', { actor: NAMED, headers: tag })).toEqual(REFUSED);
    expect(await call('PUT', '/api/code-box/snippet-openers', { actor: NAMED, headers: tag, body: { users: [] } })).toEqual(REFUSED);
    expect(await pairs()).toEqual([[OWNER, NAMED]]);

    // each condition, taken away on the engine's own rows, refuses the next run — and given back, allows it
    const again = () => run({ snippet_id: id, mode: 'sealed' }, { actor: NAMED });
    const opens = async () => { expect((await again()).status).toBe(200); };
    await q("UPDATE users SET roles = 'it,staff' WHERE user = ?", [OWNER]);                    // the owner is no longer a superuser
    expect(await again()).toEqual(SEALED_REFUSED);
    expect((await get(id, { actor: NAMED })).body.snippet.may_run).toBe(false);
    await q("UPDATE users SET roles = 'it,staff,su' WHERE user = ?", [OWNER]);
    await opens();
    await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [NAMED]);                // the named person is disabled (their token still passes the gate)
    expect(await again()).toEqual(SEALED_REFUSED);
    expect(await get(id, { actor: NAMED })).toEqual(NOT_FOUND);
    await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [NAMED]);
    await opens();
    await q("UPDATE mcp_snippets SET review_status = 'danger', review_json = ? WHERE id = ?", [JSON.stringify({ ...OK, verdict: 'danger', concerns: ['c'] }), id]);   // flagged
    expect(await again()).toEqual(needs('danger'));
    expect(await run({ snippet_id: id, mode: 'sealed', review_ack: 'none' }, { actor: NAMED })).toEqual(needs('danger'));
    const flagged = await run({ snippet_id: id, mode: 'sealed', review_ack: 'danger' }, { actor: NAMED });   // their own word: it runs, and the row says so
    expect(flagged.status).toBe(200);
    const [f] = await q(`SELECT user_id, JSON_UNQUOTE(JSON_EXTRACT(details, '$.review_status')) AS st, JSON_UNQUOTE(JSON_EXTRACT(details, '$.review_ack')) AS ack FROM admin_audit_log WHERE id = ?`, [flagged.body.run_id]);
    expect([f.user_id, f.st, f.ack]).toEqual([NAMED, 'danger', 'danger']);
    let told = [];
    for (let i = 0; i < 40 && !told.length; i++) { await new Promise((r) => setTimeout(r, 50)); told = await q("SELECT message FROM system_alerts WHERE kind = 'snippet_danger_run'"); }   // fire-and-forget: bounded wait, 2 s
    expect(told).toHaveLength(1);
    expect(told[0].message).toContain(`User ${NAMED}, a person its owner named, ticked the box`);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('casey_snippet_review', '0')");  // the read switched off, over the danger review: nothing is asked
    const off = await again();
    expect(off.status).toBe(200);
    const [o] = await q(`SELECT JSON_TYPE(JSON_EXTRACT(details, '$.review_status')) AS st, JSON_EXTRACT(details, '$.snippet_owner_user_id') AS owner FROM admin_audit_log WHERE id = ?`, [off.body.run_id]);
    expect([o.st, Number(o.owner)]).toEqual([null, OWNER]);
    await q("DELETE FROM app_settings WHERE `key` = 'casey_snippet_review'");
    expect(await again()).toEqual(needs('danger'));
    await reviewed(id);
    await opens();
    expect((await save([], {})).status).toBe(200);                                             // the owner takes them off the list
    expect(await again()).toEqual(SEALED_REFUSED);
    expect(await get(id, { actor: NAMED })).toEqual(NOT_FOUND);
    // the owner's own run is what it was
    expect((await run({ snippet_id: id, mode: 'sealed' })).status).toBe(200);
  });
});
