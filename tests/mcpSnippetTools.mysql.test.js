// tests/mcpSnippetTools.mysql.test.js
//
/**
 * Snippet box S2a on REAL MySQL — a connection files code for its person
 * (services/mcp/snippetTools.js and services/mcpSnippets.js through
 * services/mcp/grantTools.js callFor; scripts/mcpSnippetsS2aMigrate.js).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_snip_s2a_test npx jest --runTestsByPath tests/mcpSnippetTools.mysql.test.js --runInBand
 * A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
 * not 3306, a *_test database). This suite DROPS and recreates mcp_snippets,
 * mcp_grants, mcp_call_log, app_settings, mcp_tokens and users (those five: production DDL
 * from ref/database.sql, no foreign keys; mcp_snippets: by the migration
 * script itself, never from the dump). It changes no server global — one test
 * changes THIS database's default collation and puts it back — and makes no
 * account. Give it a database of its own: it shares table names with
 * tests/mcpActTools.mysql.test.js and tests/mcpOauthP1a1Migrate.mysql.test.js.
 *
 * WHAT IS LOCKED
 *   - DEPLOY ORDER: with the setting on and no table, every tool answers
 *     NOT_SET_UP and writes nothing.
 *   - The migration's run(): CHECK writes nothing; --apply creates the table
 *     and it reads back exactly; again → nothing to do; a table with another
 *     shape, a database on another collation, a missing parent → NO-GO,
 *     nothing created or altered; a result that does not read back as
 *     written → NO-GO. The foreign key refuses an orphan.
 *   - A field that is an array, an object or a number is refused before any
 *     row is written (the engine would take [0] as 0).
 *   - The code is stored BYTE FOR BYTE: \r\n, trailing spaces, a 4-byte
 *     emoji, quotes, a backslash — the engine's own SHA2 and OCTET_LENGTH of
 *     the column agree with what was sent; exactly 100,000 bytes passes,
 *     100,001 is refused.
 *   - Ownership: another person's id and another connection's id are
 *     answered exactly as a missing id, and nothing changes.
 *   - The budget (30 an hour per person, ageing, two calls at once at the
 *     limit → exactly one); the cap of 500 not withdrawn, where a snippet of
 *     an ended connection counts as withdrawn.
 *   - The setting gate on the engine's own value: absent / '0' / 'true' →
 *     not listed, refused; '1' → listed.
 *   - Ending a connection deletes no snippet; isRunnable on the engine's own
 *     row types says it is no longer offered — and the same for a connection
 *     that is not marked ended but is not live: signed out everywhere since,
 *     its person de-authorised, no key left; missing inputs are not runnable.
 *   - 100 filed in 24 hours per person, whatever became of them; `replaces`
 *     is looked up after every limit; `replaces: null` is a first filing.
 * Hosts are example.test only.
 */
'use strict';

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const script = require('../scripts/mcpSnippetsS2aMigrate');
const G = require('../services/mcp/grantTools');
const T = require('../services/mcp/snippetTools');
const S = require('../services/mcpSnippets');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpSnippetTools.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const NAMES = ['snippet_save', 'snippet_list', 'snippet_withdraw'];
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

d('snippet box S2a: filing code for the person, on real MySQL', () => {
  let pool;
  // Every wait here is bounded: a query or a call that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const PROD = ['mcp_grants', 'mcp_call_log', 'app_settings', 'mcp_tokens', 'users'];
  const GRANT = {};   // name → mcp_grants.id
  const DANA = 7; const FRED = 9;

  /** The context routes/mcp.js grantCtx builds, for person `userId` on connection `grantId`. */
  const ctxOf = (userId, grantId) => ({
    db: pool, auth: { type: 'jwt', userId, username: `user${userId}`, mcpGrant: { id: grantId, clientId: 3, levels: ['read'] } },
    ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection: { clientName: 'Example AI' },
  });
  const call = (c, name, args) => bounded(G.callFor(c.auth, c, name, args), 20000, `the ${name} call`);
  const textOf = (r) => r.content[0].text;
  const dataOf = (r) => { const t = textOf(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const me = () => ctxOf(DANA, GRANT.dana1);
  const GOOD = { title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', code: 'return await apiSend("/api/cases/1");' };
  const save = (c, over = {}) => call(c, 'snippet_save', { ...GOOD, ...over });
  const rows = () => q('SELECT * FROM mcp_snippets ORDER BY id');
  const count = async () => (await q('SELECT COUNT(*) n FROM mcp_snippets'))[0].n;
  const exists = async () => (await q("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets'"))[0].n === 1;
  const setting = async (v) => {
    await q("DELETE FROM app_settings WHERE `key` = 'mcp_snippets_enabled'");
    if (v !== undefined) await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_snippets_enabled', ?)", [v]);
  };
  /** `n` closed snippet_save rows for a person, `minutesAgo` old — what the budget counts. */
  const logged = async (userId, grantId, n, { outcome = 'ok', minutesAgo = 1 } = {}) => {
    for (let i = 0; i < n; i++) {
      await q("INSERT INTO mcp_call_log (grant_id, user_id, mcp_client_id, tool, args, outcome, created_at) VALUES (?, ?, 3, 'snippet_save', '{}', ?, NOW() - INTERVAL ? MINUTE)", [grantId, userId, outcome, minutesAgo]);
    }
  };
  /** `n` filed snippets written straight to the table. */
  const filed = async (userId, grantId, n, withdrawn = false, minutesAgo = 0) => {
    if (!n) return;
    const one = [userId, grantId, 'Example AI', 't', 'p', 'x', sha('x'), null, withdrawn ? new Date() : null, new Date(Date.now() - minutesAgo * 60000)];
    await q('INSERT INTO mcp_snippets (user_id, grant_id, client_name, title, purpose, code, code_sha256, replaces_id, withdrawn_at, created_at) VALUES ?', [Array.from({ length: n }, () => one)]);
  };
  async function runOn(opts) {
    const c = await pool.getConnection();
    const out = [];
    try { const r = await script.run(c, { say: (x) => out.push(String(x)), ...opts }); return { ...r, out: out.join('\n') }; } finally { c.release(); }
  }
  const RATE = 'RATE_LIMIT: 30 snippets filed per person per rolling hour, across all of their AI connections. Nothing was done. Fold what is left into one, or wait.';

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 10, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    await q('DROP TABLE IF EXISTS mcp_snippets');                                   // the child first: it holds a foreign key to mcp_grants
    for (const t of PROD) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const s of schemaFor(PROD)) await q(s);
    const grant = async (name, userId, host = 'app.example.test') => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version)
        VALUES (?, 3, 'https://ai.example.test/callback', ?, ?, 1)`, [userId, `https://${host}/mcp`, host]);
      GRANT[name] = r.insertId;
    };
    await grant('filler', 6); await grant('dana1', DANA); await grant('dana2', DANA, 'firm-two.example.test'); await grant('danaEnded', DANA); await grant('fred', FRED);
    // users as production types them; every grant holds one key (an unspent refresh token inside its time)
    await q(`INSERT INTO users (user, user_name, username, user_fname, user_lname, user_initials, user_type, user_auth, roles, email, ringcentral) VALUES
      (6, 'Root', 'root.person', 'Root', 'Person', 'RP', 1, 'authorized', 'su,staff', 'root@example.test', 0),
      (7, 'Dana', 'dana', 'Dana', 'Example', 'DE', 1, 'authorized - 2fa', 'staff', 'dana@example.test', 0),
      (9, 'Fred', 'fred', 'Fred', 'Example', 'FE', 1, 'authorized', 'staff', 'fred@example.test', 0)`);
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (pool) {
      await q('DROP TABLE IF EXISTS mcp_snippets').catch(() => {});
      for (const t of PROD) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  beforeEach(async () => {
    await q('DELETE FROM mcp_call_log');
    await q('UPDATE mcp_grants SET revoked_at = NULL, revoked_reason = NULL, jwt_version = 1');
    await q("UPDATE users SET user_auth = 'authorized - 2fa' WHERE user = 7");
    await q('DELETE FROM mcp_tokens');
    for (const id of Object.values(GRANT)) await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha(`made-up-key-of-grant-${id}`), id]);
    if (await exists()) await q('DELETE FROM mcp_snippets');
    await setting('1');
  });

  // ── deploy order: the setting on before the table exists ───────────────────
  describe('before the migration (no table)', () => {
    test('every tool says snippets are not set up, and nothing is written', async () => {
      expect(await exists()).toBe(false);
      for (const [name, args] of [['snippet_save', GOOD], ['snippet_save', { ...GOOD, replaces: 1 }], ['snippet_list', {}], ['snippet_withdraw', { id: 1 }]]) {
        const r = await call(me(), name, args);
        expect([name, r.isError, textOf(r)]).toEqual([name, true, T.NOT_SET_UP]);
      }
      expect(await exists()).toBe(false);
      expect((await q("SELECT COUNT(*) n FROM mcp_call_log WHERE outcome = 'ok'"))[0].n).toBe(0);   // none of them spent the budget
    });
  });

  // ── the migration ──────────────────────────────────────────────────────────
  describe('scripts/mcpSnippetsS2aMigrate.js', () => {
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

    test('the parent table missing → NO-GO, nothing created', async () => {
      await q('RENAME TABLE mcp_grants TO mcp_grants_aside');
      try {
        const r = await runOn({ apply: true });
        expect([r.ok, r.created, await exists()]).toEqual([false, false, false]);
        expect(r.out).toMatch(/mcp_grants\.id is not there/);
      } finally {
        await q('RENAME TABLE mcp_grants_aside TO mcp_grants');
      }
    });

    test('what --apply made is read back: a table that came out otherwise than written is a NO-GO, not a GO', async () => {
      // The engine stands in for one that made something else: the connection swaps one column's size in the CREATE.
      const c = await pool.getConnection();
      const out = [];
      try {
        const odd = { query: (sql, p) => c.query(sql === script.CREATE_SQL ? sql.replace('title varchar(120)', 'title varchar(121)') : sql, p) };
        const r = await script.run(odd, { apply: true, say: (x) => out.push(String(x)) });
        expect([r.ok, r.created, await exists()]).toEqual([false, true, true]);
        expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
        expect(out.join('\n')).toMatch(/mcp_snippets\.title is varchar\(121\), expected varchar\(120\)/);
      } finally {
        c.release();
        await q('DROP TABLE IF EXISTS mcp_snippets');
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
      expect(chk.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/mcpSnippetsS2aMigrate.js --apply');
      expect(chk.out).toContain(script.CREATE_SQL);

      const r = await runOn({ apply: true });
      expect([r.ok, r.created, await exists()]).toEqual([true, true, true]);
      expect(r.line).toMatch(/^GO — migration applied\./);
      expect(r.out).toMatch(/✓ verified: mcp_snippets reads back exactly as written/);

      const again = await runOn({ apply: true });
      expect([again.ok, again.created]).toEqual([true, false]);
      expect(again.line).toMatch(/^GO — mcp_snippets is in place as expected; nothing to apply\./);
      expect((await runOn({})).line).toBe(again.line);
    });

    test('what it made: the columns in order, the two bin columns, the keys, the foreign key, the comments that carry the rules', async () => {
      const cols = await q("SELECT COLUMN_NAME n, COLUMN_TYPE t, IS_NULLABLE nul, COLLATION_NAME c, COLUMN_COMMENT cm FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' ORDER BY ORDINAL_POSITION");
      expect(cols.map((c) => `${c.n} ${c.t} ${c.nul}`)).toEqual([
        'id int NO', 'user_id tinyint NO', 'grant_id int NO', 'client_name varchar(200) YES', 'title varchar(120) NO', 'purpose text NO',
        'code mediumtext NO', 'code_sha256 char(64) NO', 'replaces_id int YES', 'created_at datetime NO', 'withdrawn_at datetime YES',
      ]);
      const by = Object.fromEntries(cols.map((c) => [c.n, c]));
      expect([by.code.c, by.code_sha256.c, by.title.c, by.purpose.c]).toEqual(['utf8mb4_bin', 'utf8mb4_bin', 'utf8mb4_general_ci', 'utf8mb4_general_ci']);
      expect(by.purpose.cm).toMatch(/UNVERIFIED claim/);
      expect(by.client_name.cm).toMatch(/UNVERIFIED/);
      expect(by.user_id.cm).toMatch(/OWNER/);
      expect(by.code.cm).toMatch(/EXACTLY as filed/);
      const [t] = await q("SELECT TABLE_COLLATION c, TABLE_COMMENT cm FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets'");
      expect([t.c, /Sensitive tier \(lib\/sqlGuard\)$/.test(t.cm)]).toEqual(['utf8mb4_general_ci', true]);
      const idx = await q("SELECT INDEX_NAME n, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' GROUP BY INDEX_NAME ORDER BY INDEX_NAME");
      expect(idx.map((i) => `${i.n}(${i.c})`)).toEqual(['idx_mcp_snippets_grant(grant_id)', 'idx_mcp_snippets_user(user_id,created_at)', 'PRIMARY(id)']);
      // the foreign key refuses an orphan; a grant with snippets cannot be deleted
      const code = async (sql, p) => { try { await q(sql, p); return null; } catch (e) { return e.code; } };
      expect(await code("INSERT INTO mcp_snippets (user_id, grant_id, title, purpose, code, code_sha256) VALUES (7, 999999, 't', 'p', 'x', ?)", [sha('x')])).toBe('ER_NO_REFERENCED_ROW_2');
      await filed(DANA, GRANT.dana1, 1);
      expect(await code('DELETE FROM mcp_grants WHERE id = ?', [GRANT.dana1])).toBe('ER_ROW_IS_REFERENCED_2');
    });

    test.each([
      ['a column type', "ALTER TABLE mcp_snippets MODIFY title varchar(200) NOT NULL COMMENT 'one line, written by the AI. Longer is REFUSED by the writer, never stored cut'", /mcp_snippets\.title is varchar\(200\), expected varchar\(120\)/],
      ['the code gone case-insensitive', 'ALTER TABLE mcp_snippets MODIFY code mediumtext NOT NULL', /mcp_snippets\.code collation utf8mb4_general_ci, expected utf8mb4_bin/],
      ['a column comment', "ALTER TABLE mcp_snippets MODIFY withdrawn_at datetime DEFAULT NULL COMMENT 'other'", /mcp_snippets\.withdrawn_at comment differs/],
      ['an extra index', 'ALTER TABLE mcp_snippets ADD INDEX extra_ix (replaces_id)', /unexpected index extra_ix/],
      ['an extra column', 'ALTER TABLE mcp_snippets ADD COLUMN ran_at datetime NULL', /columns are \(.*ran_at\)/],
      ['the foreign key gone', 'ALTER TABLE mcp_snippets DROP FOREIGN KEY fk_mcp_snippets_grant', /foreign keys are \[\]/],
    ])('already there with %s different → NO-GO, never altered', async (_, alter, re) => {
      await q(alter);
      try {
        const before = (await q('SHOW CREATE TABLE mcp_snippets'))[0]['Create Table'];
        for (const apply of [false, true]) {
          const r = await runOn({ apply });
          expect([r.ok, r.created]).toEqual([false, false]);
          expect(r.out).toMatch(re);
          expect(r.line).toMatch(/^NO-GO — mcp_snippets is there with another shape/);
        }
        expect((await q('SHOW CREATE TABLE mcp_snippets'))[0]['Create Table']).toBe(before);
      } finally {
        await q('DROP TABLE mcp_snippets');
        expect((await runOn({ apply: true })).ok).toBe(true);
      }
    });
  });

  // ── the setting gate ───────────────────────────────────────────────────────
  describe('the setting gate, on the engine\'s own value', () => {
    test.each([['absent', undefined], ["'0'", '0'], ["'true'", 'true'], ["'1 ' (a trailing space)", '1 '], ['NULL', null]])('%s → not listed, a call by name is refused, nothing written', async (_, v) => {
      await setting(v);
      const c = me();
      expect(G.definitionsFor(c.auth, await G.readyFor(c)).map((t) => t.name).filter((n) => NAMES.includes(n))).toEqual([]);
      for (const [name, args] of [['snippet_save', GOOD], ['snippet_list', {}], ['snippet_withdraw', { id: 1 }]]) {
        const r = await call(c, name, args);
        expect([name, r.isError, textOf(r)]).toEqual([name, true, T.NOT_ENABLED]);
      }
      expect(await count()).toBe(0);
      expect((await q('SELECT outcome, error FROM mcp_call_log ORDER BY id')).map((r) => `${r.outcome} ${r.error}`)).toEqual(NAMES.map((n) => `refused ${n} refused: not set up`));
    });

    test("'1' → listed, and a save files", async () => {
      const c = me();
      expect(G.definitionsFor(c.auth, await G.readyFor(c)).map((t) => t.name).filter((n) => NAMES.includes(n))).toEqual(NAMES);
      expect((await save(c)).isError).toBeUndefined();
      expect(await count()).toBe(1);
    });
  });

  // ── a value is text before it is a parameter ───────────────────────────────
  describe('a field that is not text', () => {
    test('why it matters here: the engine reads the list [0] as the number 0, and a text column equals 0', async () => {
      await filed(DANA, GRANT.dana1, 1);
      expect((await q('SELECT COUNT(*) n FROM mcp_snippets WHERE title = ?', [[0]]))[0].n).toBe(1);
    });

    test.each([
      ['title', [0]], ['title', ['Close the Smith file']], ['title', { a: 1 }], ['title', 0], ['title', true],
      ['purpose', ['x']], ['purpose', { toString: 'x' }], ['purpose', 7],
      ['code', ['return 1']], ['code', { length: 3 }], ['code', 12345], ['code', null],
      ['replaces', '1'], ['replaces', [1]], ['replaces', { id: 1 }], ['replaces', 1.5],
    ])('snippet_save with %s = %j → BAD_INPUT, no row', async (field, value) => {
      await filed(DANA, GRANT.dana1, 1);
      const r = await save(me(), { [field]: value });
      expect([r.isError, textOf(r).slice(0, 10)]).toEqual([true, 'BAD_INPUT:']);
      expect(await count()).toBe(1);
      expect((await q('SELECT outcome FROM mcp_call_log'))[0].outcome).toBe('error');
    });

    test.each([['1'], [[1]], [[0]], [{ id: 1 }], [0], [true]])('snippet_withdraw with id = %j → BAD_INPUT, nothing withdrawn', async (id) => {
      await filed(DANA, GRANT.dana1, 1);
      const r = await call(me(), 'snippet_withdraw', { id });
      expect(textOf(r)).toBe('BAD_INPUT: id must be a snippet id (a whole number)');
      expect((await rows()).map((x) => x.withdrawn_at)).toEqual([null]);
    });
  });

  // ── the bytes ──────────────────────────────────────────────────────────────
  describe('the code is stored byte for byte', () => {
    const AWKWARD = '  \r\nconst s = \'it\'\'s\' + "q\\"q" + `b\\\\s`;\t \r\n// trailing spaces   \r\nconsole.log("😀 — é ñ 漢");   \n\n  ';

    test('line endings, trailing spaces, a 4-byte emoji, quotes and backslashes come back exactly; the engine\'s own hash and length agree', async () => {
      const made = dataOf(await save(me(), { code: AWKWARD }));
      const [row] = await q('SELECT code, code_sha256, OCTET_LENGTH(code) bytes, SHA2(code, 256) engine_sha, HEX(code) hex, title, purpose, user_id, grant_id, client_name, replaces_id, withdrawn_at, created_at FROM mcp_snippets WHERE id = ?', [made.id]);
      expect(row.code).toBe(AWKWARD);
      expect(row.hex).toBe(Buffer.from(AWKWARD, 'utf8').toString('hex').toUpperCase());
      expect([row.bytes, row.code_sha256, row.engine_sha]).toEqual([Buffer.byteLength(AWKWARD), sha(AWKWARD), sha(AWKWARD)]);
      expect(AWKWARD).toMatch(/\uD83D\uDE00/);
      expect([row.title, row.purpose, row.user_id, row.grant_id, row.client_name, row.replaces_id, row.withdrawn_at]).toEqual([GOOD.title, GOOD.purpose, DANA, GRANT.dana1, 'Example AI', null, null]);
      expect(Math.abs(Date.now() - row.created_at.getTime())).toBeLessThan(120000);   // filed now, in UTC
      // the call log holds none of it
      const [log] = await q("SELECT args FROM mcp_call_log WHERE tool = 'snippet_save'");
      expect(JSON.parse(log.args)).toEqual({ title: GOOD.title, purpose_length: GOOD.purpose.length, code_bytes: Buffer.byteLength(AWKWARD), code_sha256: sha(AWKWARD) });
    });

    test('exactly 100,000 bytes is stored whole; 100,001 is refused and nothing is stored', async () => {
      const head = '\r\n😀  \r\n';                       // 2 + 4 + 2 + 2 = 10 bytes
      const exact = head + 'é'.repeat(49990) + '  \r\n  \n   ';   // 10 + 99,980 + 10
      expect(Buffer.byteLength(exact)).toBe(100000);
      const made = dataOf(await save(me(), { code: exact }));
      const [row] = await q('SELECT code, OCTET_LENGTH(code) bytes, SHA2(code, 256) engine_sha FROM mcp_snippets WHERE id = ?', [made.id]);
      expect([row.code === exact, row.bytes, row.engine_sha]).toEqual([true, 100000, sha(exact)]);

      const over = exact + ' ';
      expect(Buffer.byteLength(over)).toBe(100001);
      const r = await save(me(), { code: over });
      expect(textOf(r)).toBe('BAD_INPUT: code is 100001 bytes — at most 100000');
      expect(await count()).toBe(1);
    });

    test('two codes that differ only in case are two codes (utf8mb4_bin); one that differs by a trailing space keeps its own bytes and hash', async () => {
      await save(me(), { code: 'Return 1' });
      await save(me(), { code: 'return 1' });
      await save(me(), { code: 'return 1 ' });
      expect((await q("SELECT COUNT(*) n FROM mcp_snippets WHERE code = 'Return 1'"))[0].n).toBe(1);
      // the collation pads spaces when it COMPARES; what is stored is not padded or cut
      expect((await q('SELECT OCTET_LENGTH(code) b FROM mcp_snippets ORDER BY id')).map((r) => r.b)).toEqual([8, 8, 9]);
      expect(new Set((await rows()).map((x) => x.code_sha256)).size).toBe(3);
    });
  });

  // ── ownership ──────────────────────────────────────────────────────────────
  describe('whose snippet it is', () => {
    test('`replaces`: a missing id and another person\'s are refused in the same words; one of the same person\'s other connection is a new version', async () => {
      const mine = dataOf(await save(me()));
      const freds = dataOf(await save(ctxOf(FRED, GRANT.fred)));
      const missing = await save(me(), { replaces: 999999 });
      const other = await save(me(), { replaces: freds.id });
      expect([missing.isError, textOf(missing)]).toEqual([true, T.NOT_FOUND_REPLACES]);
      expect(textOf(other)).toBe(textOf(missing));
      expect(await count()).toBe(2);
      const v2 = dataOf(await save(ctxOf(DANA, GRANT.dana2), { replaces: mine.id }));
      const v3 = dataOf(await save(me(), { replaces: v2.id }));
      expect([mine.version, v2.version, v3.version]).toEqual([1, 2, 3]);
      // the link is on the host the filing connection was made on
      expect([mine.link, v2.link]).toEqual([`https://app.example.test/?snippet=${mine.id}`, `https://firm-two.example.test/?snippet=${v2.id}`]);
      // the earlier versions are untouched
      expect((await rows()).filter((r) => r.user_id === DANA).map((r) => [r.replaces_id, r.withdrawn_at])).toEqual([[null, null], [mine.id, null], [v2.id, null]]);
    });

    test('`replaces: null` files a first version; with the hour\'s budget spent, every `replaces` id — the person\'s other connection\'s, another person\'s, a missing one — is answered identically', async () => {
      const first = dataOf(await save(me(), { replaces: null }));
      expect([first.version, (await rows())[0].replaces_id]).toEqual([1, null]);
      const otherConn = dataOf(await save(ctxOf(DANA, GRANT.dana2)));
      const freds = dataOf(await save(ctxOf(FRED, GRANT.fred)));
      await logged(DANA, GRANT.dana1, 30);
      const answers = [];
      for (const replaces of [otherConn.id, freds.id, 999999]) {
        const r = await save(me(), { replaces });
        answers.push([r.isError, textOf(r)]);
      }
      expect(answers).toEqual([[true, RATE], [true, RATE], [true, RATE]]);
      expect((await q("SELECT error FROM mcp_call_log WHERE tool = 'snippet_save' AND outcome = 'error' ORDER BY id")).map((r) => r.error)).toEqual([RATE, RATE, RATE]);
      expect(await count()).toBe(3);
      // the same under the day's limit
      await q('DELETE FROM mcp_call_log');
      await filed(DANA, GRANT.dana1, 98);
      const day = [];
      for (const replaces of [otherConn.id, freds.id, 999999]) day.push(textOf(await save(me(), { replaces })));
      expect(new Set(day).size).toBe(1);
      expect(day[0]).toMatch(/^SNIPPET_LIMIT: 100 snippets were filed for this person in the last 24 hours/);
    });

    test('the list is this connection\'s only: not the person\'s other connection\'s, not another person\'s', async () => {
      const a = dataOf(await save(me(), { title: 'mine, first', code: 'aé' }));
      const b = dataOf(await save(ctxOf(DANA, GRANT.dana2), { title: 'my other connection', replaces: a.id }));
      await save(ctxOf(FRED, GRANT.fred), { title: 'another person' });
      const c = dataOf(await save(me(), { title: 'mine, third', replaces: b.id }));
      const list = dataOf(await call(me(), 'snippet_list', {})).data;
      expect(list.map((r) => [r.id, r.title, r.version, r.replaces, r.withdrawn, r.bytes])).toEqual([[c.id, 'mine, third', 3, b.id, false, GOOD.code.length], [a.id, 'mine, first', 1, null, false, 3]]);
      expect(list[1].sha256).toBe(sha('aé'));
      expect(list[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
      expect(Object.keys(list[0])).toEqual(['id', 'title', 'version', 'replaces', 'created_at', 'withdrawn', 'bytes', 'sha256']);
      expect(dataOf(await call(me(), 'snippet_list', { limit: 1 })).data.map((r) => r.id)).toEqual([c.id]);
      expect(dataOf(await call(ctxOf(DANA, GRANT.danaEnded), 'snippet_list', {})).data).toEqual([]);
    });

    test('withdraw: another person\'s id and another connection\'s id are answered exactly as a missing id, and nothing changes; one\'s own is withdrawn once', async () => {
      const mine = dataOf(await save(me()));
      const otherConn = dataOf(await save(ctxOf(DANA, GRANT.dana2)));
      const freds = dataOf(await save(ctxOf(FRED, GRANT.fred)));
      const answers = [];
      for (const id of [999999, otherConn.id, freds.id]) {
        const r = await call(me(), 'snippet_withdraw', { id });
        answers.push([r.isError, textOf(r)]);
      }
      expect(answers).toEqual([[true, T.NOT_FOUND], [true, T.NOT_FOUND], [true, T.NOT_FOUND]]);
      expect((await rows()).map((r) => r.withdrawn_at)).toEqual([null, null, null]);
      expect((await q("SELECT outcome, error FROM mcp_call_log WHERE tool = 'snippet_withdraw' ORDER BY id")).map((r) => `${r.outcome} ${r.error}`)).toEqual(Array(3).fill(`error ${T.NOT_FOUND}`));

      const first = dataOf(await call(me(), 'snippet_withdraw', { id: mine.id }));
      expect([first.id, first.withdrawn]).toEqual([mine.id, true]);
      await q("UPDATE mcp_snippets SET withdrawn_at = '2026-01-02 03:04:05' WHERE id = ?", [mine.id]);   // any earlier time: a second call must leave it
      const second = dataOf(await call(me(), 'snippet_withdraw', { id: mine.id }));
      expect(second).toEqual({ id: mine.id, withdrawn: true, withdrawn_at: '2026-01-02T03:04:05.000Z' });
      expect(dataOf(await call(me(), 'snippet_list', {})).data.map((r) => r.withdrawn)).toEqual([true]);
    });
  });

  // ── the budget and the cap ─────────────────────────────────────────────────
  describe('how many', () => {
    test('30 an hour per person: the 30th passes, the 31st is refused; an hour-old save, another person\'s and a refused one do not count; the person\'s other connection does', async () => {
      await logged(DANA, GRANT.dana1, 19);
      await logged(DANA, GRANT.dana2, 10);                       // the same person, another connection
      await logged(DANA, GRANT.dana1, 25, { minutesAgo: 61 });   // aged out
      await logged(FRED, GRANT.fred, 30);                        // someone else
      await logged(DANA, GRANT.dana1, 5, { outcome: 'error' });  // refused saves spend nothing
      expect((await save(me())).isError).toBeUndefined();        // the 30th
      const r = await save(me());
      expect([r.isError, textOf(r)]).toEqual([true, RATE]);
      expect(textOf(await save(ctxOf(DANA, GRANT.dana2)))).toBe(RATE);
      expect(await count()).toBe(1);
    });

    test('two saves at once at 29: exactly one is filed', async () => {
      await logged(DANA, GRANT.dana1, 29);
      const both = await Promise.all([save(me(), { title: 'one' }), save(ctxOf(DANA, GRANT.dana2), { title: 'two' })]);
      expect(both.map((r) => !!r.isError).sort()).toEqual([false, true]);
      expect(textOf(both.find((r) => r.isError))).toBe(RATE);
      expect(await count()).toBe(1);
    });

    test('the day\'s limit: with 99 filed in 24 hours one more is filed, at 100 no more — whatever became of them; older ones and another person\'s do not count', async () => {
      await filed(DANA, GRANT.dana1, 49);
      await filed(DANA, GRANT.dana2, 30, true);                 // withdrawn since: still filed today
      await filed(DANA, GRANT.danaEnded, 20);                   // through a connection that has ended: still filed today
      await q("UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'user' WHERE id = ?", [GRANT.danaEnded]);
      await filed(DANA, GRANT.dana1, 60, false, 24 * 60 + 5);   // over 24 hours old
      await filed(FRED, GRANT.fred, 120);                       // another person's
      expect(await S.filedToday(pool, DANA)).toBe(99);
      expect((await save(me())).isError).toBeUndefined();       // the 100th
      const before = await count();
      const r = await save(me());
      expect([r.isError, textOf(r)]).toEqual([true, 'SNIPPET_LIMIT: 100 snippets were filed for this person in the last 24 hours, across all of their AI connections. Nothing was saved. Wait, and tell the person.']);
      expect(textOf(await save(ctxOf(DANA, GRANT.dana2)))).toBe(textOf(r));   // per person, whichever connection
      expect(await count()).toBe(before);
      // one of them passing 24 hours makes room for one
      await q('UPDATE mcp_snippets SET created_at = UTC_TIMESTAMP() - INTERVAL 1445 MINUTE WHERE user_id = ? AND withdrawn_at IS NOT NULL LIMIT 1', [DANA]);
      expect((await save(me())).isError).toBeUndefined();
      expect(textOf(await save(me()))).toBe(textOf(r));
    });

    test('the cap: with 499 held one more is filed; at 500 no more; withdrawn ones and those of an ended connection do not count', async () => {
      const OLD = 3 * 24 * 60;                         // filed days ago: the day's limit is not what is measured
      await filed(DANA, GRANT.dana1, 399, false, OLD);
      await filed(DANA, GRANT.dana2, 100, false, OLD);
      await q('DELETE FROM mcp_tokens WHERE grant_id = ?', [GRANT.dana2]);   // dana2 has LAPSED (no key left) but is not marked ended: its snippets are still held
      await filed(DANA, GRANT.dana1, 40, true, OLD);   // withdrawn: not held
      await filed(DANA, GRANT.danaEnded, 40, false, OLD);   // an ended connection's are not held
      await filed(FRED, GRANT.fred, 40, false, OLD);   // another person's
      await q("UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'user' WHERE id = ?", [GRANT.danaEnded]);
      expect(await S.heldBy(pool, DANA)).toBe(499);
      const made = dataOf(await save(me()));
      expect(await S.heldBy(pool, DANA)).toBe(500);
      const before = await count();
      const r = await save(me());
      expect([r.isError, /^SNIPPET_LIMIT: this person already holds 500 snippets that are not withdrawn\. Nothing was saved\./.test(textOf(r))]).toEqual([true, true]);
      expect(textOf(await save(ctxOf(DANA, GRANT.dana2)))).toBe(textOf(r));   // per person, whichever connection
      expect(await count()).toBe(before);
      // withdrawing one makes room for one
      await call(me(), 'snippet_withdraw', { id: made.id });
      expect((await save(me())).isError).toBeUndefined();
      expect(textOf(await save(me()))).toBe(textOf(r));
      // another person is not held back by it
      expect((await save(ctxOf(FRED, GRANT.fred))).isError).toBeUndefined();
    });
  });

  // ── a connection that ends ─────────────────────────────────────────────────
  describe('when the connection is no longer live', () => {
    const tokens = require('../services/mcpOauthTokens');
    const row = async (id) => (await q('SELECT * FROM mcp_snippets WHERE id = ?', [id]))[0];
    const runnable = async (id, version = 1) => { const r = await row(id); return S.isRunnable(r, await S.grantOf(pool, r.grant_id), version); };

    test('grantOf reads what isRunnable needs, on the engine\'s own types', async () => {
      const g = await S.grantOf(pool, GRANT.dana1);
      expect(Object.keys(g).sort()).toEqual(['has_key', 'id', 'jwt_version', 'revoked_at', 'user_auth', 'user_id']);
      expect([g.id, g.user_id, g.revoked_at, g.jwt_version, g.has_key, g.user_auth]).toEqual([GRANT.dana1, DANA, null, 1, 1, 'authorized - 2fa']);
      expect(await S.grantOf(pool, 999999)).toBe(null);
    });

    test('ended: its snippets stay as history and are no longer offered', async () => {
      const live = dataOf(await save(me()));
      const gone = dataOf(await save(me()));
      await call(me(), 'snippet_withdraw', { id: gone.id });
      expect([await runnable(live.id), await runnable(gone.id), await runnable(live.id, null)]).toEqual([true, false, true]);
      expect(S.isRunnable(await row(live.id), await S.grantOf(pool, GRANT.fred), 1)).toBe(false);   // another person's grant row

      await q("UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'password_change' WHERE id = ?", [GRANT.dana1]);
      expect(await count()).toBe(2);                                    // nothing deleted
      expect((await row(live.id)).withdrawn_at).toBe(null);             // nothing cascaded
      expect(await runnable(live.id)).toBe(false);
      expect(await S.heldBy(pool, DANA)).toBe(0);
    });

    test('not marked ended, and still not live: everyone signed out since, the person de-authorised, no key left, inputs missing', async () => {
      const made = dataOf(await save(me()));
      expect(await runnable(made.id, 1)).toBe(true);
      // everyone was signed out: the grant holds version 1, the switch now says 2
      expect(await runnable(made.id, 2)).toBe(false);
      await q('UPDATE mcp_grants SET jwt_version = 2 WHERE id = ?', [GRANT.dana1]);
      expect([await runnable(made.id, 2), await runnable(made.id, 1)]).toEqual([true, false]);
      await q('UPDATE mcp_grants SET jwt_version = 1 WHERE id = ?', [GRANT.dana1]);
      // the person
      for (const auth of ['disabled', 'unauthorized', '']) {
        await q('UPDATE users SET user_auth = ? WHERE user = ?', [auth, DANA]);
        expect([auth, await runnable(made.id)]).toEqual([auth, false]);
      }
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [DANA]);
      expect(await runnable(made.id)).toBe(true);
      // the key: spent, run out, gone
      await q('UPDATE mcp_tokens SET spent_at = UTC_TIMESTAMP() WHERE grant_id = ?', [GRANT.dana1]);
      expect(await runnable(made.id)).toBe(false);
      await q('UPDATE mcp_tokens SET spent_at = NULL, expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE grant_id = ?', [GRANT.dana1]);
      expect(await runnable(made.id)).toBe(false);
      await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() + INTERVAL 1 DAY WHERE grant_id = ?', [GRANT.dana1]);
      expect(await runnable(made.id)).toBe(true);
      await q('DELETE FROM mcp_tokens WHERE grant_id = ?', [GRANT.dana1]);
      expect(await runnable(made.id)).toBe(false);
      expect(await S.heldBy(pool, DANA)).toBe(1);   // the cap goes by revoked_at alone: a lapsed connection's snippet is still held
      // missing inputs fail closed: the bare grant row, no version
      await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, UTC_TIMESTAMP() + INTERVAL 1 HOUR)", [sha('another-made-up-key'), GRANT.dana1]);
      expect(await runnable(made.id)).toBe(true);
      const bare = (await q('SELECT id, user_id, revoked_at FROM mcp_grants WHERE id = ?', [GRANT.dana1]))[0];
      expect([S.isRunnable(await row(made.id), bare, 1), S.isRunnable(await row(made.id), bare, null), S.isRunnable(await row(made.id), await S.grantOf(pool, GRANT.dana1)), S.isRunnable(await row(made.id), null, 1)]).toEqual([false, false, false, false]);
      // a person with no users row
      await q('DELETE FROM users WHERE user = ?', [DANA]);
      try { expect(await runnable(made.id)).toBe(false); } finally {
        await q("INSERT INTO users (user, user_name, username, user_fname, user_lname, user_initials, user_type, user_auth, roles, email, ringcentral) VALUES (7, 'Dana', 'dana', 'Dana', 'Example', 'DE', 1, 'authorized - 2fa', 'staff', 'dana@example.test', 0)");
      }
      expect(typeof tokens.grantIsLive).toBe('function');
    });
  });
});
